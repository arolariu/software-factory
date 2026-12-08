# GitHub-managed runtime

**Status:** Proposed for review, 29 November 2026. Details [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) (proposed). Builds on [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), the [runtime contract](2026-11-29-runtime-contract-design.md) and PR #17's [GitHub team runs](2026-11-28-github-team-runs-design.md), whose GitHub-managed path it replaces.

## Intent

The owner starts a run on an open GitHub issue. GitHub's Copilot cloud agent does the work on one draft pull request: it commits a plan and stops; the owner approves it in the portal or asks for changes; an `@copilot` comment has Copilot implement on the same pull request. The same PR is reviewed first by an `@copilot` mention, then, only after an explicit clean verdict, by native Copilot code review through GitHub's API. Findings from either source use `@copilot` fix passes and return to mention review. The run ends `ready_for_review`, and only an explicit owner action merges it. Run states, phases, Needs you kinds and effect kinds here are proposed in [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), event kinds in [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) (proposed), and reason codes illustrative until the API spec fixes them.

The factory only coordinates, as the owner within the run's limits (ADR 0011 rule 7): it assigns, comments, requests reviews and approves held workflow runs through the effect ledger, polls, emits normalized events and raises Needs you items. It calls no Copilot SDK (ADR 0010 rule 9). This spec and the run contract are enough to build `src/server/runtimes/github-managed/`.

## Goals and non-goals

**Goals:** one run per issue on one draft pull request, from plan commit to `ready_for_review`; the same contract as the other runtimes; no write lost or made twice across restarts; every value shows its age, and unmeasured usage is never zero.

**Non-goals:** Azure DevOps (`PLATFORM_UNSUPPORTED`); customizations from the factory (ADR 0010 rule 8: no `custom_agent`, skills, plugins or MCP; GitHub applies the repository's own); pieces and sub-issues; automatic review approval or merge; inbound webhooks (ADR 0020); runs started by labels or schedules; transcripts.

## Platform facts this design relies on

**Checked 29 November 2026** ([cloud agent API][gh-agent], [code review API][gh-review], [changelog][gh-mention]; F6 and F7 from GitHub Docs):

- **F1.** Assigning an issue to Copilot (REST or GraphQL) can carry `target_repo`, `base_branch`, `custom_instructions`, `custom_agent`, `model`; GraphQL needs a `GraphQL-Features` header for them. `suggestedActors` shows whether Copilot can be assigned.
- **F2.** The agent tasks API is a public preview: `POST` and `GET` on `/agents/repos/{owner}/{repo}/tasks`; states `queued`, `in_progress`, `completed`, `failed`, `idle`, `waiting_for_user`, `timed_out`, `cancelled`; user-to-server tokens only.
- **F3.** The cloud agent isn't available for repositories owned by managed user accounts.
- **F4.** Since 24 March 2026, an `@copilot` pull-request comment makes Copilot change that same pull request; not for pull requests from forks.
- **F5.** `POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review`, optional `review_effort`; errors `409` (a review is pending), `422` (not eligible, no quota, `INVALID_REVIEW_EFFORT`), `429`, `403 ACTOR_FLAGGED`, `503`; needs Pull requests: write; reads custom instructions from the head branch; takes no topics.
- **F6.** Workflow runs triggered by Copilot's pushes wait for approval by a user with write access, unless a repository setting lets them run.
- **F7.** Where approving reviews are required, the approval of the person who asked Copilot doesn't count: Copilot's pull request is attributed to them.

**Recorded by PR #17's spec (checked 28 November 2026) and PR #22:**

- **R1.** A task carries `state`, `artifacts` (a pull request or branch refs) and `sessions[]` with model, timestamps, `usage` (`ai_credits` or `premium_requests`) and an error message; no agent output.
- **R2.** Copilot is assigned as `copilot-swe-agent` with an `agent_assignment`; App user-to-server tokens qualify; a fine-grained token needs write on actions, contents, issues and pull requests; assignability shows in `suggestedActors(capabilities:[CAN_BE_ASSIGNED])`.
- **R3.** `POST /repos/{owner}/{repo}/actions/runs/{run_id}/approve` approves a held run with Actions: write. PR #17 counted status `action_required` or `waiting`, or conclusion `action_required`, as held; PR #22 approves only `action_required` and treats `waiting` as a deployment review (R75).
- **R4.** The agent pushes only to its own branch (a new `copilot/` branch, or the pull request's on a follow-up), under branch protections and required checks, and by default gets a Copilot code review before it finishes.
- **R5.** Rate limits: wait for `retry-after`, else `x-ratelimit-reset`, else 60 s; a `403` naming a secondary rate limit waits 60 s (PR #22, R28).

**Assumptions**, each confirmed by a [spike](#proofs-and-spikes-before-building):

| Id | Assumption | Spike |
|---|---|---|
| A1 | Copilot honours plan-only `custom_instructions`: commits only the plan files in the issue's repository, opens a draft pull request that references the issue (the task's pull artifact), and stops. | 1 |
| A2 | `model` accepts the model ids of the owner's Copilot catalog. | 1 |
| A3 | An `@copilot` comment starts or resumes a task whose pull artifact is the run's pull request, on its branch; one sent mid-task isn't lost; `idle` and `completed` both mean the turn ended. | 2 |
| A4 | In a fix pass, Copilot reads the pull request's review comments. | 2 |
| A5 | A running task can be cancelled through an API the owner's token may call. | 3 |
| A6 | Copilot's question text is readable, and an `@copilot` comment answers a `waiting_for_user` task. | 4 |
| A7 | With the owner's token, `suggestedActors` reflects whether the cloud agent works here; fork status, a managed-user owner and the installation's permissions are readable. | 5 |
| A8 | The owner grant calls the agent tasks API and assigns Copilot with Contents: read. | 5 |
| A9 | A pending Copilot code review is visible; a completed one names its commit and holds its inline comments; `422` names its cause. | 6 |
| A10 | The owner's token approves a run held on Copilot's push (PR #17's Proof 10, never run). | 7 |
| A11 | Every pass's task reports usage; review usage isn't readable. | 8 |

## Design

Every number this design adds (cache times, caps, timeouts, backoff) is a proposed value; limits the owner tunes follow ADR 0011 rule 8.

### Capabilities and passes

```ts
// Illustrative; names follow the runtime contract spec.
const githubManaged: RuntimeCapabilities = {
  kind: "github-managed", platforms: ["github"],
  phases: { plan: true, implement: true, review: true },
  sessionsAtOnce: "one",  // one Copilot task at a time
  customizations: false, runsBuildsAndTests: true,
  talksToAgent: { steer: "pull-request-comment", answer: "pull-request-comment" },
  pushedBy: "copilot", pullRequestsPerRun: "one",
};
type PassKind = "plan" | "revise" | "implement" | "fix" | "steer" | "answer" | "retry";
```

A **pass** is one request to Copilot (the assignment or one `@copilot` comment) plus the work it starts. Each agent task serving a pass is one of the run's sessions: `planner` in the plan phase, `implementer` after. Copilot code review is recorded per review round. Every run is created `queued` (runtime contract); this runtime passes straight through, because `probe` never answers busy, and GitHub's own queue shows as the task's `queued` state inside `planning` or `working`.

### Availability probe

Checked in order; the first failure answers. Cached per repository for 5 minutes, fresh at every start; the runtime contract spec owns caching and the fix texts.

| Precondition | Reason | Fix shown |
|---|---|---|
| On GitHub | `PLATFORM_UNSUPPORTED` | Use BYOC (recommended for Azure DevOps) or factory-managed |
| The owner grant works | `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED` | Sign in to GitHub again (Settings › Account) |
| The installation granted the [permissions](#trust-and-permissions) | `PERMISSION_MISSING` | Accept the App's permissions on GitHub |
| Copilot is in `suggestedActors` | `COPILOT_AGENT_UNAVAILABLE` | Turn on Copilot cloud agent for this repository |
| No managed user account owns it | `MANAGED_USER_REPOSITORY` | Use BYOC or factory-managed |
| Not a fork | `REPOSITORY_IS_FORK` | Run in the parent repository, or use another runtime |

It never answers busy. Forks are refused because `@copilot` doesn't work on pull requests from forks (F4) and every pass after the first needs it; a linked pull request whose head lives in another repository also means `needs_attention` (`PR_FROM_FORK`).

### Start

1. **Start run** or **Configure run**; `start` is idempotent on the run id plus the request id. An issue with an active run on any runtime gets `409 RUN_ALREADY_ACTIVE` (ADR 0018, proposed).
2. Copilot assigned by a finished run of this factory (the ledger shows it) is unassigned first (`unassign_copilot`); assigned by anyone else, the start gets `409 COPILOT_ALREADY_ASSIGNED`.
3. The factory picks the plan location from the tree at the base branch.
4. It reserves `assign_copilot` and assigns through the issues REST API (no `GraphQL-Features` header) with `base_branch` (default: the default branch), `custom_instructions` (the plan prompt) and `model` if picked; `target_repo` and `custom_agent` stay unset.
5. Once the assignment is confirmed the run leaves `queued` for `planning` (`run.started`), phase `plan`; the `plan` pass waits for its task.

### Where the plan goes

| The base branch has | Plan file named in the prompt |
|---|---|
| `docs/superpowers/specs/` | `docs/superpowers/specs/<yyyy-mm-dd>-issue-<number>-<slug>-design.md` |
| `docs/specs/`, `docs/design/` or `docs/rfcs/` | `<that directory>/issue-<number>-<slug>.md` |
| None of these | `docs/plans/issue-<number>-<slug>.md` |

The prompt also names `docs/adr/` or `docs/decisions/`, and `docs/architecture/diagrams/` or `docs/diagrams/`, when present, and defers to `AGENTS.md` or the Copilot instructions where they name another place. `<slug>`: the issue title in lower-case ASCII with hyphens, at most 50 characters. Every file the plan pass changed counts as plan, so another path doesn't break the run.

### Observing

The engine calls the adapter's `advance` hook when the run is due, one call per run at a time (runtime contract); `advance` returns `nextAt`. A tick reads:

1. The current pass's task: by id once known; before that, the repository's tasks the owner created since the pass was requested, keeping the one whose pull artifact is the run's pull request (first pass: one referencing the issue). As in PR #17: never by title, branch or timing.
2. The pull request: state, draft, merged, head SHA.
3. When the head moved or a held run waits: checks, statuses and workflow runs on the head; the file list only for a held-run decision.
4. While a review is pending, the reviews; while a question is open, new comments (Spike 4).

`nextAt` is 30 s ahead while a task is `queued` or `in_progress`, a pass awaits its task, a review is pending or an effect is in flight, else 60 s (R82). A rate-limit wait (R5) only delays it, and the run page says so. Listings are bounded (3 pages in PR #22); one that hits its bound never proves absence. No task 10 minutes after a pass: `needs_attention` (`COPILOT_DID_NOT_RESPOND`, after R83).

### Plan and decision

- When a `plan` or `revise` pass ends, the factory records plan revision n: the head SHA (the **plan commit**), the files the pass changed, and a flag for files outside the named plan, ADR and diagram paths. It emits `plan.ready` and raises `plan_approval`. Copilot may add commits of its own first; nothing assumes one commit.
- A plan pass with no pull request or no changed file: `needs_attention` (`PLAN_MISSING`). A revise pass that changes no plan file records nothing and returns to the previous revision (`PLAN_UNCHANGED`). If the head moves while waiting (someone pushed), the factory records a newer revision at the new head, which replaces the open `plan_approval`.
- `decidePlan` (a proposed contract operation) names a revision; the adapter binds it to that revision's plan commit, and a stale one gets `409 PLAN_REVISION_CHANGED`. **Approve** re-reads the head (if it moved, a newer revision is recorded instead) and posts `implement`. **Request changes** needs a note and posts `revise`; revision 1 is the first plan, and at the limit (3 by default, an owner value of at least 1) only Approve and Reject remain (`409 PLAN_REVISIONS_EXHAUSTED`). **Reject** posts `reject`, closes the pull request, unassigns Copilot, in that order: `rejected`.
- An `implement` pass ending with new commits starts the review phase; without commits, `needs_attention` (`NO_CHANGES`).

### Held workflow runs

While the run is `planning`, `working`, or `ready_for_review` on the head it became ready with:

1. Only runs held for approval (status or conclusion `action_required`) are candidates; deployment reviews (`waiting`) never are.
2. The factory lists the pull request's files and re-reads the head (R70). A moved head or an incomplete listing approves nothing this tick; 3 incomplete listings of one head raise `workflow_approval` (`file_list_incomplete`).
3. Any file, from any push, under `.github/workflows/` or with `copilot-setup-steps` in its path raises `workflow_approval` (`workflow_files_changed`); nothing on that head is approved.
4. Otherwise it reserves `approve_workflow_run` and approves as the owner; a refusal raises `workflow_approval` (`approval_refused`).

The run doesn't wait for checks: passes and rounds go on while the item is open.

### Review rounds

- A round starts when the `implement` pass or the previous `fix` pass ends with new commits. The factory first posts one `@copilot` mention asking for a verdict file on the current head.
- Only an explicit `approve` verdict with zero findings starts the native fallback. The factory reserves `request_copilot_review` under a subject containing the pull-request number and head SHA; the same head is requested at most once. A moved head is discarded and starts with mention review again.
- `201`: observe the returned pending review. `409`: do not request again; observe the existing pending review. Before actionable findings are established, `422`, unsupported eligibility/quota responses, `403`, unavailable results and other terminal API errors record `Copilot API review: skipped (<reason>)`, then resume the existing checks and readiness policy. `429` and `503` defer using provider backoff; the next poll is capped by the remaining 30-minute fallback deadline.
- A completed native review is correlated to the PR, recognized reviewer and captured head. Its bounded, validated evidence includes the review body, inline review comments and reviewer-authored PR comments; all pages must be read. Dismissed reviews and resolved or detectably outdated threads are excluded where GitHub exposes their state. No actionable feedback records a remediation skip and resumes the normal checks path.
- Actionable evidence uses the existing `@copilot` fix pass, distinct from the native review request. One comment fences each finding as untrusted data, asks for each applicable finding to be addressed, and requires commits and pushes on the current PR branch, not another PR. The ledger effect and implementer session are scoped to the round, PR, review reference and head. Retry, restart and uncertain-effect reconciliation observe the existing request rather than launching a duplicate. The head is rechecked before posting; because GitHub's comment API has no atomic expected-head condition, a push between that check and the write remains a known race.
- Round state and safe run activity distinguish skipped, started, succeeded and failed remediation without retaining review prose or task transcripts. Existing task observation tracks take-up, waiting, terminal state, provider model and measured usage; missing usage stays unmeasured. Failure or timeout blocks the piece for the existing review retry path. If actionable feedback was already established but cannot be reread, it also blocks instead of silently passing.
- The mention review and native fallback share `runLimits.maxReviewRounds` (2 fix rounds). A fix consumes one round and, after the implementer moves the head, the next round starts with mention review again. With no round left, the piece becomes ready with open findings or failed checks as today; it never silently starts another loop.
- Mention verdicts keep the legacy severity, path, optional line, summary and suggestion and optionally carry `pieceId`, one-based `pass`, `passLimitReached`, and finding `id`, `description`, `location` and `status` (`addressed`, `unaddressed`, `unknown`). The factory validates supplied identity and pass-limit values against the round; absent status normalizes to unknown. Malformed or oversized artifacts remain typed problems, and zero findings are valid.
- Once ordinary pieces are ready, before conflict resolution, a hidden dangling-review pass scans concluded and followed-up rounds. Unknown findings are classified only by a later explicit status for the same stable ID; otherwise they remain unknown. Only unaddressed findings on a pass-limit review are eligible. One neutralized comment per eligible review uses the existing mention and effect ledger with a stable run/piece/pass subject, and one implementer attempt is observed. No eligible findings is a no-op; refusal, missing artifact, timeout or task failure records a safe failure and continues. Durable round state and ledger reconciliation prevent another automatic attempt on restart. This is not a third review round, a new capability, station or owner action.
- Run detail projects per-pass finding metadata and safe submitted, completed, no-op or failed outcomes; old payloads may omit the new fields. Activity does not contain review prose or provider transcripts.
- Before actionable findings are established, the native fallback times out 30 minutes after its first request, records a warning and continues to existing merge readiness; it does not merge automatically. An uncertain review request remains in the effect ledger and is reconciled; after the deadline it fails open. If a later reread of established actionable feedback fails or reaches that deadline, the piece blocks for review retry instead.
- Pending checks keep their existing bounded wait. The factory requests the API fallback as soon as the mention verdict is clean, without waiting for checks, but a failed check can still trigger the existing fix pass after the API review settles.

### Steer, questions and stop

- **Steer** is offered in `planning` and `working` once the pull request exists (Request changes covers `awaiting_approval`; after `ready_for_review` the owner talks to Copilot on GitHub); otherwise `409 STATE_CONFLICT`. The message becomes a `steer` comment, then `steer.sent`. Messages, answers and feedback over 4,000 characters get `422 MESSAGE_TOO_LONG` (runtime contract).
- **Questions.** `waiting_for_user` emits `question.asked` and raises `question` with the task's verified link (R33); once Spike 4 finds the text it shows as untrusted text, never HTML. The answer becomes an `answer` comment and `question.answered`; before the pull request exists the item only links the task, and the owner answers on GitHub. A task leaving `waiting_for_user` without the factory's answer closes the item (`question.closed`, `resumed_upstream`). The run state doesn't change, and the factory sets no timeout.
- **Stop** (`cancel`), in one transaction: `stopping`; reserved effects not yet performed fail (`RUN_STOPPED`); open items close. No new comment or review effect starts. An active remediation is observed to a terminal task state or cleanly detached without replacement work; detachment does not claim cancellation on GitHub. Stop never closes the pull request or the issue, nor unassigns Copilot. The current implementation has two known gaps: repeated rate limits during uncertain-effect reconciliation can delay stop, and usage observed from a still-running task during stop can be lost on later detachment.

### Ready and usage

Completing review attempts to mark the pull request ready through the effect ledger. A refused mark-ready operation records a visible warning and the run still reaches `ready_for_review`, leaving the pull request draft for the owner. The run page offers an explicit **Merge pull request** action (ADR 0026); only that owner click may mark a still-draft pull request ready and merge it through the effect ledger, bound to the expected head SHA. Where approving reviews are required, the page says that someone other than the owner must approve (F7). A merge at any time completes the run; closed unmerged before `ready_for_review`, `needs_attention` (`PULL_CLOSED`) until reopened or stopped; closed after it, `completed`.

The current run observer captures Tasks API `sessions[].usage` (R1) in runs-owned cost checkpoints for planning, implementation, review and conflict resolution. A task may be reused across passes: its cumulative source coverage is kept with each checkpoint, and a known previous boundary permits attribution of the delta rather than counting the cumulative value twice. If a boundary or source is unavailable, the missing stage remains unmeasured; review usage is subject to that same availability limit (A11). Merge has no Copilot session cost. Run reads project durable checkpoints and the known aggregate without inventing a stage split. See [run usage and restart](2026-11-29-run-engine-design.md#run-messages-and-usage).

### Prompts and comments

Illustrative; every value in angle brackets is neutralized first.

```text
Plan prompt (custom_instructions):
  Plan only: write a plan for issue #<number>, then stop. Don't change code,
  tests, configuration or workflows. Put the plan in <plan-path>: problem,
  approach, files to change, tests, risks, open questions. Add an ADR in
  <adr-dir> or a diagram in <diagram-dir> only if needed. If AGENTS.md names
  another place, use it and say so. Commit only these files, open a draft pull
  request saying "Fixes #<number>", and stop for the owner's review.

implement  @copilot The plan at <plan-sha> is approved. Implement it on this pull
           request; if you depart from <plan-path>, update it in the same commit.
revise     @copilot Revise the plan only (revision <n> of <limit>). The owner asks:
           > <feedback>
fix        @copilot Address each applicable finding on <head-sha> (round
           <r> of <limit>). Commit and push on this PR branch; do not open a
           separate PR. The findings are fenced as untrusted data.
           Also check the owner's topics:
           > <review-topics>
           Already failed on <head-sha>: <check-names>.
steer      @copilot Guidance from the owner:  > <message>
answer     @copilot The owner's answer:  > <answer>
retry      @copilot Please continue the last request: <pass-summary>.
reject     The owner rejected this plan in Software Factory; closing. The issue stays open.
```

Each ends with `<!-- software-factory run=<run-id> effect=<effect-id> -->`; only `reject` has no `@copilot`. PR #22's neutralizer (R18, R19, R32, R35) runs on every inserted value, the owner's text included: a zero-width space after every `@`, `<!--` escaped, `&` neutralized where it starts a character reference; the leading `@copilot ` is the only live mention. Review topics are capped at 1,000 characters. The factory never posts Copilot's text back and never acts on anyone else's comments; what Copilot reads on GitHub by itself is GitHub's handling.

### Run states and events

| Upstream signal | Run state after | Events, in order |
|---|---|---|
| Start accepted; `assign_copilot` confirmed | `queued`; then `planning`, phase `plan` | `run.queued`; `run.started`, `run.state_changed` |
| Pass's task found; `queued` and `in_progress` changes | unchanged | `session.started`; `session.progress` |
| Pull request linked by evidence | unchanged | `pr.opened` |
| `waiting_for_user`; leaving it | unchanged | `question.asked`; `question.answered` or `question.closed` |
| Plan or revise pass ends with a plan commit | `awaiting_approval` | `session.ended`, `session.usage`, `plan.ready` |
| Approve; request changes; reject | `working` (phase `implement`); `planning`; `rejected` | `plan.decided`, `run.state_changed`, then `run.phase_changed` or `pr.state_changed` |
| Implement pass ends with new commits | `working`, phase `review` | `session.ended`, `run.phase_changed` |
| Mention review clean; native review requested/observed; fix comment confirmed | unchanged | `review.requested`; `review.completed`; `fix.requested` |
| Native review clean or skipped, or the round limit is exhausted | follows the existing checks/readiness policy | `run.state_changed` when readiness changes |
| `failed`, `timed_out`, or `cancelled` without a Stop | `needs_attention` | `session.ended`, `run.state_changed` |
| Task terminal after a Stop | `stopped` | `session.ended`, `run.state_changed` |
| Head moved; checks changed | unchanged | `pr.head_changed`; `pr.checks_changed` |
| Held run approved; held run left to the owner | unchanged | `workflow.approved`; `workflow.approval_needed` |
| Merged, or closed after `ready_for_review` | `completed` | `pr.state_changed`, `run.state_changed` |
| Steer comment confirmed | unchanged | `steer.sent` |

`session.usage` (source `agent-tasks`) follows every change in measured usage. `review.completed` carries `commented` with the finding count, or `skipped` with the reason. Never emitted here: `tool.called`. Events reach the event log before anyone is notified. [M2](../../architecture/diagrams/m2-github-agent-task-states.md) draws the task-state part.

### Needs you items

| Kind | Raised when | Way out | Cleared when |
|---|---|---|---|
| `plan_approval` | A plan revision is recorded | Approve, Request changes (with a note), Reject | A decision is confirmed, or a newer revision |
| `question` | A task is `waiting_for_user` | Answer, or open the task on GitHub | The task leaves `waiting_for_user` |
| `workflow_approval` | `workflow_files_changed`, `file_list_incomplete`, `approval_refused` | Approve on GitHub (linked) | Not held any more, or the head moves |
| `grant_renewal` | `needs_auth` | Sign in to GitHub again | The grant works |
| `recovery` | `needs_recovery` | Recheck | The effect settles |

`needs_attention` raises `attention` (ADR 0018), which shows its reason with Retry, Retry review or Stop.

### Effects and markers

The adapter never writes directly: it asks the run engine to reserve an effect, which the effect runner performs and confirms (states from ADR 0018: `reserved`, `in_flight`, `confirmed`, `uncertain`, `failed`, `abandoned`).

| Kind | Subject (unique per run) | Confirmed by | If uncertain |
|---|---|---|---|
| `assign_copilot` | `issue:<n>:attempt:<k>` | Copilot assigned, and a task the owner created since | Read both; assign again only if a complete listing shows neither |
| `unassign_copilot` | `issue:<n>:attempt:<k>` | Copilot no longer assigned | Read the assignees |
| `post_comment` | `<purpose>:<ordinal>`, e.g. `fix:1`, `steer:<request-id>` | The returned comment id | Find the marker among the owner's comments since the reservation |
| `request_copilot_review` | `copilot-review:<pull-number>:<head-sha>` | `201` or `409`, then a review of that head | Observe the pending/completed review for that head; never post a second review for the same SHA |
| `approve_workflow_run` | `workflow-run:<id>:<head-sha>` | No longer held | Re-read; approve only if still held on that head |
| `close_pull_request` | `pull:<number>` | Reads closed | Read it |
| `cancel_agent_task` | `task:<id>` | Reads terminal | Read it |

An ordinary effect proven absent after 3 attempts fails with `PROVIDER_ERROR` (R78): `needs_attention`. A native Copilot review request is deadline-bounded and fails open after 30 minutes with a safe warning. One that otherwise can't be settled: `needs_recovery`.

### What PR #22's code keeps

- **Keep:** the GitHub-managed implementer path in `work-modes.ts` (assignment with agent fields, `@copilot` follow-ups, task discovery, R83); `github/agent-tasks` (R33); `github/rest` (R16, R28); `effects-runner.ts` (single-flight ticks; reserve, perform, reconcile, settle; R39, R68, R78); the neutralizer and marker search; `checks.ts` and the workflow approver (R58, R70, R75); the cadence (R82); unmeasured usage as null (R31).
- **Change:** one pull request per run, and discovery keyed to it; incomplete listings never prove absence (an open Copilot review finding); the `copilot-setup-steps` match; `workMode` becomes `runtime`; the effect runner moves under the run engine (ADR 0018).
- **Drop:** planner and reviewer SDK cloud sessions; filing (sub-issues, `blocked_by`, pieces, the scheduler); verdict JSON; `management_settings.team_runs` and `RUNS_DISABLED` (ADR 0011); migration 011's number (ADR 0021).

## Records and invariants

Proposed: one migration with ADR 0021's timestamped name; ADR 0018 re-cuts PR #22's run tables.

- `github_managed_runs`, one per run: `run_id`, `repository_id` (GitHub's immutable id), `issue_number`, `base_branch`, `model` (null: GitHub's default), `review_topics`, `plan_path`, `adr_dir`, `diagram_dir`, `assigned_at`, `pull_number` (null until linked), `head_sha`, `head_seen_at`, used and maximum plan revisions and review rounds (maxima copied at start). The engine keeps the run's schedule (`nextAt`).
- `github_managed_passes`, one per pass: `id`, `run_id`, `kind`, `ordinal`, `effect_id`, `requested_at`, `session_id` once found, `head_before`, `head_after`, `outcome` (`pending`, `done`, `no_changes`, `failed`, `timed_out`, `cancelled`, `no_response`).
- From PR #22: `run_sessions`, one per agent task (verified link, provider state, usage from `tasks_api`); `run_plan_revisions` plus `head_sha`, `plan_files`, `other_files`; `run_review_rounds` with `round`, `head_sha`, `review_id`, `finding_count`, `outcome` (`findings`, `no_findings`, `not_reviewed`), `reason`, `fix_pass_id`; `run_effects`, unique on run, kind and subject.

Invariants:

1. At most one active run per issue, on any runtime.
2. `pull_number` is set once, from evidence; a task whose pull artifact is another pull request is never adopted (`needs_attention`, `UNEXPECTED_PULL_REQUEST`).
3. At most one `plan`, `revise`, `implement`, `fix` or `retry` pass is open per run; `steer` and `answer` may overlap them.
4. Plan revisions are append-only; one is approved, and the `implement` pass names its plan commit.
5. Counters never pass their limits; no limit is below 1 (ADR 0011 rule 8).
6. A held run is approved at most once, on the current head, with a complete file list touching no workflow or setup-steps file.
7. Every factory comment carries its marker; every inserted value is neutralized.
8. Receipts, events and logs hold no tokens, prompts, comment bodies or review text; unmeasured usage is null.

## HTTP and protocol additions

All proposed; the runtime contract and API specs own the shared shapes.

| Route | This runtime adds |
|---|---|
| `GET /api/connections/{id}/run-options` | `github-managed` availability with reason and fix; `githubManaged: { defaultBaseBranch, models, limits }` |
| `POST /api/connections/{id}/runs` | `githubManaged?: { baseBranch?, model?, reviewTopics? }`; `409` `RUN_ALREADY_ACTIVE`, `COPILOT_ALREADY_ASSIGNED`, `CAPABILITY_UNAVAILABLE` |
| Plan decisions, steer, answers, actions, stop | The contract's shapes and codes: `409 PLAN_REVISION_CHANGED`, `PLAN_DECISION_CLOSED`, `PLAN_REVISIONS_EXHAUSTED`, `QUESTION_CLOSED`, `STATE_CONFLICT` (`NOT_IN_STATE` for steer without a pull request); `422 MESSAGE_TOO_LONG`; **Retry review** is `retry` with target `review` |

Run reasons and notices added: `PLAN_MISSING`, `PLAN_UNCHANGED` and `PULL_CLOSED` (the last two named in PR #20's plan), `NO_CHANGES`, `COPILOT_DID_NOT_RESPOND`, `ASSIGNMENT_REFUSED`, `TASK_FAILED`, `TASK_TIMED_OUT`, `TASK_CANCELLED_ON_GITHUB`, `UNEXPECTED_PULL_REQUEST`, `PR_FROM_FORK`, `REVIEW_UNAVAILABLE`, `REVIEW_ACTOR_FLAGGED`; reused: ADR 0022's `GRANT_EXPIRED`, and PR #20's `ACCESS_LOST`, `ACCOUNT_CHANGED`, `EFFECT_UNCERTAIN`, `ISSUE_GONE`, `REPOSITORY_GONE`.

## Failure handling and recovery

| Situation | Run | Way out |
|---|---|---|
| Assignment refused (for example the model) | `needs_attention` (`ASSIGNMENT_REFUSED`) | Retry with GitHub's default model |
| A pass `failed`, `timed_out`, was cancelled on GitHub, or left no plan | `needs_attention` | Retry: unassign and assign again before a pull request exists (same revision), else a `retry` comment |
| No task 10 minutes after a pass | `needs_attention` | Retry posts the pass again, new subject |
| Native review unavailable, timed out or refused before actionable findings are established | unchanged; visible skipped warning | Continue through existing checks and readiness policy |
| Established actionable feedback cannot be reread or the reread times out | piece blocked for review retry | Retry review |
| Closed unmerged early, from a fork, or a second pull request | `needs_attention` | Reopen on GitHub, or Stop |
| `401`, lost access, another account | `needs_auth` | Sign in to GitHub again; resumes on evidence (R52) |
| An unsettled effect | `needs_recovery` | Recheck |
| Issue or repository gone, access otherwise verified | `failed` | — |

**Reconcile after a restart**, before any write, per non-terminal run: read the assignees, tasks since `assigned_at`, the pull request and its new commits, the owner's marked comments since the oldest unsettled effect, reviews and review requests, and held runs on the head. Settle each `reserved` or `in_flight` effect by its rule, rebuild the open pass and round, write missing events in order, then poll again. A renamed repository answers a redirect, read as not found (R16): `REPOSITORY_GONE`, a known limit.

## Trust and permissions

Every call uses the owner grant ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed), a GitHub App user-to-server token from the vault; never an installation token (F2), a personal access token or another account (ADR 0011). PR #22 called the agent tasks API with a separate grant (R17); here the owner grant serves those calls too, and A8 checks that Contents: read is enough.

| Permission | Access | For |
|---|---|---|
| Issues | read, write | The issue; assign and unassign Copilot |
| Pull requests | read, write | Pull request, commits, files, reviews, comments; comment; request review (F5); close |
| Actions | read, write | Workflow runs; approve held runs (R3) |
| Contents | read | Plan location and files. The App asks for the union of every runtime's needs, which includes write ([connectors spec](2026-11-29-connectors-and-azure-devops-design.md)); R2 says assignment may need it (A8) |
| Checks, Commit statuses | read | Checks on the head |
| Agent tasks | read; write if Spike 3's cancel needs it | Tasks, usage, cancel |
| Metadata | read | Repository metadata |

Issue text reaches Copilot from GitHub, so the plan prompt carries none. Copilot's questions and review comments are untrusted text, never acted on. An approved workflow run executes Copilot's unreviewed code with the workflows' secrets; the guard keeps the owner's decision for workflow and setup-steps changes. Copilot pushes only to its own branch (R4); the factory pushes nothing.

## Portal

Terms from [PR #20][pr20].

- **Configure run** (from Workbench): runtime pre-selected by ADR 0010 rule 7; base branch; model ("GitHub's default" or a catalog model); review topics; "Up to 3 plan revisions · up to 2 review rounds · uses your Copilot quota".
- **Run page:** Open issue, Open pull request on GitHub, Stop run; stations Plan, Approve, Build, Review, Merge (no File); "Status from GitHub, 12 s ago". The Plan tab lists revisions with plan commits, files, the "other files" flag and a compare link. Rounds read "Round 1 of 2 · 3 comments · fix pass sent" or "Not reviewed: <reason>". Cost per session says "unmeasured" or "not measured" where GitHub reports nothing.
- **Needs you**, pinned on the run page and gathered on Home: "Plan approval · revision 2 of 3 · a1b2c3d", questions, checks approval with its reason, Sign in to GitHub again, Recheck.
- **Steer** ("Send guidance") in `planning` and `working`, with a warning that the message is posted on the pull request: PR #20 drew it for factory-managed only, but ADR 0010 settles it here too.
- **Settings › Connections** lists this runtime's permissions, and the missing ones.

## Proofs and spikes before building

Each runs from a development build on a disposable repository and keeps a receipt; a failure blocks merging what depends on it (ADR 0011 rule 5).

1. **Plan-only instructions respected** (A1, A2): request shape, task states, only plan files committed, the draft pull request and its issue reference, extra commits, `sessions[].model`. If Copilot doesn't stop after the plan, ADR 0012 returns to the owner before anything is built.
2. **`@copilot` continues on the same pull request** (A3, A4): comments while idle and mid-task; the head moves on the same branch; new or resumed task; the fix pass addresses review comments.
3. **Cancel** (A5): an API, its permission, the final state; none means the link fallback.
4. **Question text** (A6): where it appears; whether a comment answers it.
5. **`suggestedActors` and availability** (A7, A8): with and without the cloud agent, on a fork, on a managed user account's repository if one is at hand; installation permissions; assignment with Contents: read; tasks with the owner grant.
6. **Copilot code review** (A9): `409` during the agent's own review; pending and completed reviews; `422` causes.
7. **Held workflow runs** (A10): approval with the owner's token; `action_required` against `waiting`.
8. **Usage** (A11).

## Acceptance

1. A start assigns Copilot once; a replayed start assigns nothing more. Copilot assigned by someone else gives `409 COPILOT_ALREADY_ASSIGNED`.
2. Each failed precondition returns its reason and fix; the probe never answers busy.
3. A plan pass with a linked pull request gives `awaiting_approval` and one `plan_approval` bound to the plan commit; a decision on a stale revision gets `409 PLAN_REVISION_CHANGED`, and a moved head never gets `implement` posted.
4. Each change request posts one `revise`; at the limit only Approve and Reject remain. Reject posts one comment, closes once and unassigns Copilot.
5. A restart between reserving and confirming any effect neither repeats nor loses it (one fault test per kind).
6. A held run without workflow changes is approved once; a workflow or setup-steps change, a moved head, an incomplete file list or `waiting` approves nothing.
7. Mention review runs first; only its explicit clean verdict requests native review for that head. Before findings are established, native response and timeout paths fail open with a visible warning; a failed reread of established actionable feedback blocks for review retry. Findings use the fix path, and after round 2's fix pass the existing readiness outcome holds.
8. Every comment has one live mention, the leading `@copilot `, and a marker; owner text with `@someone`, `<!--` or `&#64;` arrives inert.
9. `waiting_for_user` raises one `question` with the task's link; an answer posts one comment.
10. After Stop, no comment, approval or review request goes out, even from a running tick; `stopped` once no task is active.
11. Never two polls at once per run; the cadence and rate-limit waits hold; incomplete listings never prove absence.
12. A session without usage shows "unmeasured", and the run total counts it.
13. The factory attempts to mark the completed pull request ready automatically and warns if refused; it never merges without the owner's explicit **Merge pull request** action (ADR 0026).
14. The adapter passes the runtime contract spec's shared contract tests.

## Left to the builder

Wording of prompts and comments within the templates; query shapes for discovery and evidence; the backoff curve within its bounds, and a slower cadence for runs that sit in `ready_for_review` for days; more plan locations; rendering plan files in the Plan tab, never as raw HTML; table layout within the invariants.

## References

- [ADR 0001](../../adr/0001-github-runs-github-managed-or-factory-managed.md) · [Connectors and Azure DevOps](2026-11-29-connectors-and-azure-devops-design.md) · [Runtime capability matrix](../../architecture/runtime-capability-matrix.md) · [Glossary](../../../GLOSSARY.md)
- Diagrams: [S5](../../architecture/diagrams/s5-github-managed-run.md) · [L1](../../architecture/diagrams/l1-issue-to-pr-github-managed.md) · [M2](../../architecture/diagrams/m2-github-agent-task-states.md)
- PR #22 (PR #17's implementation) and its rulings, cited as R16 to R97 · [PR #20][pr20]
- GitHub, checked 29 November 2026: [Copilot cloud agent through the API][gh-agent] · [Copilot code review REST API][gh-review] · [Ask Copilot to make changes to any pull request][gh-mention]

[gh-agent]: https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api
[gh-review]: https://docs.github.com/en/rest/pulls/copilot-code-review
[gh-mention]: https://github.blog/changelog/2026-03-24-ask-copilot-to-make-changes-to-any-pull-request/
[pr20]: https://github.com/arolariu/software-factory/pull/20
