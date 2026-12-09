# GitHub-native team runs

**Status:** design. Revises the GitHub-managed work mode of [GitHub team runs](2026-11-28-github-team-runs-design.md). The factory-managed work mode keeps that design but is unavailable (see [Why](#why)).

## Intent

A GitHub-managed run delivers one GitHub issue as **one pull request**, and Copilot does every step of it on GitHub:

```text
Start ─> Plan: Copilot, assigned to the issue, opens a draft pull request with the plan, an ADR and diagrams
      ─> Approve in Factory (request changes ─> @copilot revises the documents in the same pull request)
      ─> Implement: an @copilot mention per piece of the plan, in that pull request
            <─loop─> Review: another @copilot mention, with review instructions
      ─> The pull request is marked ready for review ─> merged ─> End
```

The plan isn't throwaway. It's published as documents in the pull request that also delivers the change, so the decision record and the code ship together. The developer approves the plan in Factory, and Factory then drives Copilot through the pieces with `@copilot` mentions.

## Why

Factory can't start Copilot cloud sessions. With the Copilot SDK, `createSession({ cloud: { repository } })` is refused with a requested session ID (`Cannot specify sessionId when creating a remote session in the cloud`) and fails without one (`Unhandled method session.create`). `sessions.open` reports `Standalone server does not support host call 'request_sessions_open_remote'`, and resuming an existing Copilot task gives `Session not found`. This was reproduced on 2026-11-29 with SDK 1.0.34, `@microsoft/copilot-sdk` 2.0.2-preview.5 and the Copilot CLI 1.0.112 as the runtime, both in-process and as a child process, in every client mode, on Linux and Windows.

Both work modes started the planner (and later the reviewer) as an SDK cloud session, so every run failed at planning. GitHub-managed work now uses only GitHub's REST and GraphQL APIs, which Factory already calls with the requester's GitHub App user token:

- assigning Copilot to an issue with `agent_assignment` (base branch, custom instructions, model) opens a draft pull request;
- a pull request comment that mentions `@copilot` starts a new Copilot session on that pull request, which keeps the context of earlier sessions;
- the agent tasks API reports each task's state, pull requests and usage.

## Goals

- A GitHub-managed run produces exactly one pull request, holding the plan documents and the implementation.
- Copilot writes the plan, implements it and reviews it. Factory never edits the repository itself.
- The developer approves, revises or rejects the plan in Factory, and Factory posts what Copilot needs to continue.
- Factory reads Copilot's results from files in the pull request at its head commit: the plan's machine-readable block, and each review's verdict.
- The existing safeguards hold: the effect ledger (reserve, perform, reconcile, settle), held CI approved only when no workflow file changed, never closing or merging pull requests, Stop, per-request capability checks, at most 3 plan revisions and 2 review rounds per piece.

## Non-goals

- SDK cloud sessions in GitHub-managed runs. The factory-managed mode keeps its code and shows as unavailable until GitHub allows them.
- Sub-issues per piece, and a pull request per piece.
- Running pieces in parallel: one pull request means one Copilot session at a time.
- Choosing models for the `@copilot` mentions: GitHub doesn't take a model there, so mention sessions run on GitHub's Auto model. The run's implementer and reviewer are recorded as `auto`; the resolver initially records the pinned merger, falling back to the implementer when the saved merger is absent or unavailable. A provider-reported actual model replaces that attribution. Only the assignment that writes the plan takes the run's planner model; final merge remains an owner action.
- Admitting new factory-managed runs while cloud sessions are unavailable: `admit` accepts only GitHub-managed runs while keeping the factory-managed runtime code.
- Rendering diagrams in Factory. GitHub renders the Mermaid diagrams in the documents.

## Anti-goals

- Factory approving a plan, merging, closing the pull request, or editing the plan documents.
- Posting an `@copilot` mention after a run is stopped, or while an earlier mention's session is still running.
- A run that silently stalls. Every wait has a limit and ends in a state that names what's needed.

## The documents

Copilot writes them under `docs/plans/issue-<N>/`, where `<N>` is the parent issue's number:

| File | Contents |
| --- | --- |
| `plan.md` | The specification: the problem, goals and non-goals, the approach, risks, at least one Mermaid diagram of the change, and the pieces. It ends with a fenced `json` block holding the machine-readable plan. |
| `adr.md` | An architecture decision record: context, decision, alternatives considered, consequences. |
| `reviews/piece-<id>-round-<r>.md` | One per review round. A short review that ends with a fenced `json` block holding the verdict. |

The plan block uses the existing schema in `src/server/runs/plan.ts` (a summary and 1 to 6 pieces, each with an `id`, `title`, `scope`, 1 to 8 `acceptanceChecks` and `dependsOn`). The verdict block uses the existing schema in `src/server/runs/verdict.ts`. Factory reads `plan.md` and the review files through the contents API at the pull request's head commit. The last fenced `json` block in a file is the one that counts.

## The run

### Planning

1. Start run assigns Copilot to the parent issue (`assign_copilot`, subject `assign:plan`), with the default branch as the base, the run's planner model, and the planner instructions as custom instructions. The instructions name the documents above, require the plan block, and say the session writes only the plan documents and keeps the pull request in draft.
2. Factory finds Copilot's task and pull request with the existing discovery: the requester's tasks since the assignment, linked to a pull request that closes the parent issue. It records the pull request on the run and a planner session row (`github_managed`) for the task.
3. When the task's session ends (the task is `idle` or `completed`), Factory reads `plan.md` at the head commit and validates the plan block.
   - Valid: the plan becomes the next revision, with the head commit it was read at, and the run waits for approval.
   - Missing or invalid: Factory mentions `@copilot` once to fix only the plan documents, naming the problem. A second failure for the same revision holds the run in Needs attention (`PLAN_INVALID`).
4. A task that fails, times out or is cancelled holds the run in Needs attention (`PLANNING_FAILED`). A task waiting for input (`waiting_for_user`) holds it with `PLANNER_WAITING` and links the pull request. No pull request found within 10 minutes of the assignment also holds it with `PLANNING_FAILED` and the note "Copilot's pull request wasn't found."

**Starting over.** Assigning Copilot to an issue it's already assigned to starts no new task, so the assignment first unassigns Copilot when it's assigned (`unassign_copilot`, subject `unassign:plan:<attempt>`), then assigns it (`assign:plan:<attempt>`), except it never unassigns once the run's own assignment was attempted. A pull request left by an earlier stopped or rejected run stays open for the developer, discovery never adopts a pull request recorded by any run of the repository, and the new assignment opens a new one. Planning reads `plan.md` at the pull request's current head commit. **Retry planning** reuses what the run has: with a pull request, it mentions `@copilot` on it to write or fix the plan documents (`mention:replan:<attempt>`); without one, it reassigns.

### Approval

The run view shows the plan's summary and pieces, links to `plan.md` and `adr.md` at the revision's head commit, and the pull request. The developer:

- **approves:** Factory comments on the pull request that the revision was approved in Software Factory, without mentioning Copilot, and starts the pieces (a refused decision comment is skipped without a note, since it is only an audit trail);
- **requests changes:** Factory mentions `@copilot` to revise only the plan documents, quoting the feedback, and the run returns to planning for the next revision;
- **rejects:** the run ends as rejected and leaves the pull request to the developer. Factory posts nothing: a rejected run is finished, so the engine never acts on it again.

The three-revision limit and the decision rules (a decision names the revision the developer saw) are unchanged.

### Pieces

Pieces run one at a time, in dependency order, in the run's pull request.

1. **Implement:** Factory mentions `@copilot` to implement the piece: its title, scope and acceptance checks, a pointer to the plan documents, and the rules (commit to this pull request, don't edit the plan documents, keep the pull request in draft). The piece is `implementing`.
2. **Review:** when that session ends, Factory mentions `@copilot` with the review instructions: review this piece's changes against the plan and its acceptance checks, write `reviews/piece-<id>-round-<r>.md` ending with the verdict block, and change nothing else. The piece is `in_review`.
3. When the review session ends, Factory reads the review file at the head commit:
   - `approve`: the piece waits for the pull request's checks (below), then is `ready`;
   - `changes_requested` with a round left: Factory mentions `@copilot` to fix the listed findings (the piece is `revising`), then requests the next review round;
   - `changes_requested` with no round left: the piece is `ready` with its open findings, as today;
   - a missing or invalid review file: the piece is blocked (`reviewer_failed`), and **Retry review** posts the review mention again.
4. A session that fails, or a mention that no session takes up within 10 minutes, blocks the piece (`implementer_failed` or `reviewer_failed`). **Retry piece** posts the implement mention again.

### Checks

Held workflow runs on the pull request's head are approved as today: once per head, as the requester, never when the pull request changes `.github/workflows/` or its file list is incomplete, and never deployment gates. A piece's last head is judged by today's rules: failed checks with a round left get a fix mention naming the failed checks, and count as that round. A piece also becomes `ready` as today, with a visible note, when its checks fail with no round left or are still pending after 30 minutes. The run can therefore reach ready for review with failing or unfinished checks, and the run view says so.

### What Factory verifies after each session

Instructions alone don't bind Copilot, so after each session Factory compares the pull request's head when the mention was confirmed with its head when the session ended (the compare API), and acts on what changed:

| Session | Expected | When it isn't |
| --- | --- | --- |
| Planning or plan fix | Only files under `docs/plans/issue-<N>/` change | The revision is still shown for approval, with a warning naming how many other files the pull request changes. |
| Revise | `plan.md` changes since the last revision's head | The run is held in Needs attention (`PLAN_UNCHANGED`), and Retry planning mentions Copilot again. An unchanged plan doesn't count as a revision. |
| Implement or fix | At least one file changes, and none under `docs/plans/issue-<N>/` other than the reviews | No change blocks the piece (`implementer_failed`, "Copilot made no changes"). A changed plan document adds a note to the piece: "The plan documents changed after approval." |
| Review | Only that round's review file changes | The verdict doesn't count; when a round is left, the round is used and the next review round is requested. With no round left, the piece is `ready` with the note "The last review also changed code." |

The review file must be among the session's changes, so a retried round can't be satisfied by an earlier attempt's file. A comparison response without a file list reads as incomplete, and change classification counts a renamed file under both its new and previous paths (once per category touched). Every finished request retires its session row, and after recording a new head the phase re-reads the run before comparing heads.

### Blocked pieces

Pieces never run past a blocked piece: the next piece starts only when every earlier piece in plan order is `ready`. A blocked piece holds the run in Needs attention (`PIECES_BLOCKED`) with that piece's retry action, as today. Running ahead would stack later commits on unfinished work.

### Completion

When every piece is `ready`, the optional conflict stage runs before the run
becomes `ready_for_review`. A timeout holds it in Needs attention; an explicit
owner refresh can reconcile the timeout using live, head-bound PR validation
without restarting a resolver. The PR remains draft until the owner explicitly
merges; `mark_ready` and `merge_pull` then run through the effect ledger under
ADR 0026. A merged pull request completes the run. A pull request closed
without merging, or one GitHub no longer returns, holds the run in Needs
attention (`PULL_CLOSED`), where only Stop is offered.

### Stop

As today: Stop posts no further mentions, waits for a running session to end, and the run is `stopped`. The pull request stays as it is.

## Factory and GitHub

| Step | Call | Effect kind and subject |
| --- | --- | --- |
| Assign the planner | `DELETE`, then `POST /issues/{parent}/assignees` with `agent_assignment` | `unassign_copilot`, `unassign:plan:<attempt>`; `assign_copilot`, `assign:plan:<attempt>` |
| Mention Copilot to rewrite the plan on Retry planning | `POST /issues/{pull}/comments` | `post_comment`, `mention:replan:<attempt>` |
| Mention Copilot to fix the plan block | same | `post_comment`, `mention:plan-fix:<attempt>` |
| Mention Copilot to revise the plan | same | `post_comment`, `mention:revise:<attempt>` |
| Note a plan decision | same, without a mention | `post_comment`, `comment:decision:<revision>` |
| Implement a piece | same | `post_comment`, `mention:implement:<piece>:<attempt>` |
| Review a piece | same | `post_comment`, `mention:review:<piece>:<round>` |
| Fix findings or failed checks | same | `post_comment`, `mention:fix:<piece>:<round>` |
| Approve held CI | `POST /actions/runs/{id}/approve` | `approve_workflow_run`, unchanged |
| Mark ready for review | GraphQL `markPullRequestReadyForReview` | `mark_ready`, `ready:<pull>` |
| Read a document | `GET /contents/{path}?ref={sha}` | none (a read) |
| See what a session changed | `GET /compare/{base}...{head}` | none (a read) |

Every comment carries the existing run marker, so an uncertain comment is reconciled by finding its marker on the pull request. Factory never posts a mention while any Copilot session on the pull request is `queued`, `in_progress` or `waiting_for_user`; it waits and records a visible note instead. Session activity counts from the request row's reservation, while the 10-minute take-up limit counts from the request's confirmation. A request follows its task in priority order: a running task (`queued`/`in_progress`) first, then the row's own task once seen working, then the most recently updated task. Each tick reads at most the 3 most recently observed task IDs plus tasks listed since the row. A task is "ended" once it is `idle` or `completed` after being seen working, moving the head, or passing the take-up limit. GitHub may report follow-up sessions in the same task or in a new one.

## Records

Migration 011 hasn't shipped, so it changes in place:

- `runs` gains the run's pull request: `pull_number`, `pull_url` and `pull_head_sha`, all null until the planner's pull request is found.
- `run_plan_revisions` gains `head_sha`, the head commit the plan was read at, and `outside_files`, how many files outside the plan documents the pull request changed then (both null for factory-managed revisions).
- `run_sessions` drops the rule that only implementers can be GitHub-managed, so GitHub-managed planner and reviewer rows can record their tasks. Its unique index `run_session_ids` applies only to factory-managed rows, since GitHub-managed rows may share one Copilot task.
- `run_effects.kind` gains `mark_ready`.
- Pieces in GitHub-managed runs have no sub-issue and no pull request of their own.

## Portal

- **Configure run:** for GitHub-managed work, the planner model picker stays (it sets the assignment's model); the effort and the implementer and reviewer pickers are hidden, with a note that Copilot's work in the pull request uses the model GitHub picks. The factory-managed option is disabled with the reason `CLOUD_SESSIONS_UNAVAILABLE`: "GitHub doesn't let Software Factory start Copilot cloud sessions yet."
- **Run view:** the run's pull request (draft or ready) at the top; the plan with links to `plan.md` and `adr.md` at the revision's head; the approval form as today; pieces with their state, review round, findings and blocker notes, without sub-issue or pull request links; and Copilot's sessions with their task links.
- **Labels:** `CLOUD_SESSIONS_UNAVAILABLE`, `PULL_CLOSED` and `PLAN_UNCHANGED` are added.
- **Settings:** while cloud sessions are unavailable, the owner's **Factory-managed only** setting offers no runs. The default, **GitHub-managed and factory-managed**, offers GitHub-managed runs.

## Proofs and acceptance

The proof CLI (`scripts/prove-team-runs.sh`) is unchanged. Proofs 1 to 4 and 6 to 9 need SDK cloud sessions and can't pass until GitHub allows them. Proofs 5 and 10 cover the REST behavior this design uses: assigning Copilot with instructions and a model, `@copilot` follow-ups on its pull request, and approving held CI.

The build is done when the engine, portal and tests implement this design and the gates pass. The first GitHub-managed run on a disposable repository is the acceptance test for the GitHub behavior the design relies on:
- the assignment opens a draft pull request with only the plan documents;
- each mention's session can be seen to start and end through the tasks API;
- `markPullRequestReadyForReview` works with the user's token.

A proof for this flow is a follow-up.

## Approaches

| Approach | Trade-off | Decision |
| --- | --- | --- |
| **One pull request per run, on GitHub:** plan documents, approval in Factory, `@copilot` mentions to implement and review | Pieces run one at a time, and only the plan's model can be chosen. Everything runs through documented GitHub APIs, and the plan ships with the change. | **Chosen** by the developer. |
| Planner and reviewer as model conversations inside Factory, implementers assigned per sub-issue | Works today with structured output and model choice, but the plan isn't published and the run still spreads over many pull requests. | Declined. |
| Keep SDK cloud sessions | Blocked by GitHub. | Kept for factory-managed only, unavailable. |

## Calls made for the developer

These weren't in the request. Each is a proposal to check:

1. One `@copilot` mention per piece, in dependency order, rather than one mention for the whole plan, so each piece is reviewed on its own.
2. Review after every piece, not once at the end.
3. Reviews are committed as files with a verdict block, because Factory can read a file reliably and the review stays with the pull request.
4. Factory comments on the pull request when a plan is approved, without mentioning Copilot, as an audit trail. A rejection posts nothing.
5. Only the planner model is selectable for GitHub-managed runs.
6. The old GitHub-managed path (sub-issues and a pull request per piece) is removed, not kept beside the new one. Filing sub-issues stays for factory-managed runs.
7. Factory checks what each session changed, as described in [What Factory verifies after each session](#what-factory-verifies-after-each-session), and warns or holds rather than trusting the instructions.
8. Today's check fallbacks stay, so a run can reach ready for review with failing or unfinished checks, and says so.
9. A blocked piece holds the run rather than letting later pieces stack on top of it.

## Left to the builder

The exact instruction and mention wording; how the GitHub-managed phases are split into modules; the run-detail field names for the pull request and document links; and the tests.
