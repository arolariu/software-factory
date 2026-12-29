# Run engine

The [engine](../../src/server/slices/runs/engine/engine.ts) advances runs even when no browser is
open. This guide follows the running code. Use the
[runtime matrix](runtime-capability-matrix.md) to see what each runtime needs before a run starts, and
the [data model](data-model.md#runs) for how runs are stored.

Both runtimes share one model: the run's states, plan decisions, pieces, activity, recovery actions
and owner-confirmed merge. The [dispatch tables](../../src/server/slices/runs/engine/dispatch.ts)
pick the phase handler from the run's stored `workMode` and state, never from a new default. The
phases themselves differ: [GitHub assignments and mentions](diagrams/s5-github-managed-run.md) or
[local SDK turns](diagrams/s6-factory-managed-run.md).

## States and transitions

[Shared constants](../../src/shared/slices/runs/constants.ts) define the stored values, and
[M1](diagrams/m1-run-states.md) shows the common path. A new run starts in `planning`. A **turn** can be
queued while its **run** is already active, and a provider's task state is not a run state.

| State | What it takes to move on |
|---|---|
| `planning` | A linked pull request and valid plan documents. The planner can correct an invalid plan; unresolved problems need attention. |
| `awaiting_approval` | The owner decides on the latest revision. Approval creates the pieces and enters `working`; a change request returns to planning; rejection ends the run. |
| `working` | Each piece needs its prerequisites, implementation, review and any fixes. Pending checks wait; blockers can need a decision. |
| `resolving_conflicts` | The pull request is checked against its base and any resolution is validated. A changed head can invalidate earlier evidence. |
| `ready_for_review` | The factory waits for a merge. This is neither a GitHub approval nor a command to merge. |
| `completed`, `rejected`, `stopped`, `failed` | Terminal. Late observations may still arrive; they do not restart work. |

`filing` and `waiting_for_merge` stay in the stored vocabulary for compatibility. Today's runs enter
`working` directly, without filing sub-issues.

The [shared piece context](../../src/server/slices/runs/piece-context.ts) runs only plans in the
current schema, on both runtimes. The [upgrade](../../src/server/slices/runs/legacy-upgrade.ts)
rewrites older plans and verdicts at startup, before any run advances. It keeps the approval and its
dates, adds no path limits and records no check results. An owned GitHub-managed run that waited only
because its plan was v1 resumes; no other run changes state. If an approved plan still can't be read,
the run needs attention. This includes a v2 plan from another installation that lacks a field, for
example because it was shortened to fit a large snapshot.

## Planning source

The [connector worker](../../src/server/slices/repo-connectors/github-cache-worker.ts)
refreshes checked GitHub.com connections one at a time on startup and every
15 minutes. A slow sweep skips ticks. One failed connection does not end the
sweep. A new issue run also [refreshes before planning](../../src/server/slices/runs/planning-base.ts),
after admission and the start receipt. A queued refresh can serve several
launches. If it has already started, those launches wait for another attempt.

The engine checks the current owner, grant, connection generation, repository
ID, push access, open issue and admitted default branch. A change since
admission holds planning rather than switching branches. A stale copy of
a former default is not evidence of such a change: discard that candidate
and check the admitted branch directly. Stop and changes of ownership
or access invalidate pending work. A receipt replay does not dispatch a turn.

- **Factory-managed:** seed a private clone from the verified commit, then
  fetch the admitted default branch from the bound GitHub origin. If no
  usable seed exists, clone directly. Success is fresh even after a cache
  failure. Only a classified transient fetch failure permits the exact
  retained commit, after verifying its objects. A separate successful
  remote lookup must show that the run branch is absent. If checks fail,
  hold for retry rather than adopting a branch. Recheck the repository
  identity and default after checkout. Record the actual checkout with the
  workspace and planner turn before enqueue. If an interrupted planner's
  workspace has expired and the branch has not been published, restore
  the recorded commit or hold if it is unavailable. Do not move the
  planner to a newer default or overwrite unexpected local commits.
- **GitHub-managed:** record the cache observation or, without a usable
  copy, verify the live GitHub branch tip. Assign by branch through the
  [effect ledger](#the-effect-ledger). Reconcile uncertain assignments
  before another attempt. Neither discovery nor mentions repeat the launch
  refresh. Record the PR base ref and SHA separately at discovery and when
  they change; only a new base branch adds an activity note. The tip may differ from the launch observation even when
  the PR head has not moved. Neither SHA pins the cloud agent.

An older verified copy has no age limit but is **stale**, never fresh,
after a transient network error, rate limit or supported server failure.
It cannot replace provider access or authorize offline work. See
[local GitHub copy](../operations.md#local-github-copy) for recovery.

## Plan and review documents

The [path builders](../../src/server/slices/runs/runtimes/github-managed/documents.ts) resolve files
under `docs/plans/issue-<number>/` in the **target** repository. They are not Software Factory's own
ADRs or designs.

| File | What the engine checks |
|---|---|
| `plan.md` | [Plan v2](../../src/server/slices/runs/instructions/plan-v2.ts): required Markdown sections, a Mermaid diagram and a trailing JSON block tied to the issue. Pieces have target paths, acceptance checks, verification steps and dependencies. |
| `adr.md` | Context, decision, alternatives and consequences. A plan without it is incomplete. |
| `reviews/piece-<id>-round-<n>.md` | [Verdict v2](../../src/server/slices/runs/instructions/verdict-v2.ts): piece, round, reviewed head, evidence per acceptance check, findings and verdict. A finished session is not a valid verdict by itself. |

Both JSON blocks are limited to 32 KiB. The
[instruction blueprints](../../src/server/slices/runs/instructions/blueprint.ts) and validators are
shared; each runtime decides how to deliver instructions, obtain the files and check the changed paths.
Examples and limits live with the validators, not in this guide.

If a reviewer changes other files and exhausts the review attempts, the piece needs attention and
the owner can retry its review. A discarded review is not an approval.

On GitHub-managed runs, a native review request and the resulting review have different GitHub
identifiers. The factory uses a unique Copilot review on the requested pull request and head, submitted
at or after the request, when the identifiers do not match. This correlation cannot prove who requested
the review. Multiple candidates or an unknown submission time remain unresolved until the bounded
wait ends. If a request's response was lost and no such review exists, the request is made again.
An approved review's body alone is informational; active inline or pull-request comments
still enter remediation.

## Owner commands

[Routes](../../src/server/slices/runs/routes.ts) validate requests against the
[shared schemas](../../src/shared/slices/runs/schemas.ts), and the
[command handlers](../../src/server/slices/runs/commands/commands.ts) check ownership, state and input.

- **Start** (`POST /api/connections/:id/runs`) sends `startRequestId`. Plan decisions, actions, merges and takeovers send `requestId`. A
  repeat returns the stored receipt. Stop needs no ID: the run's state guards it.
- **Merge** runs in the [completion module](../../src/server/slices/runs/engine/completion.ts). The owner
  confirms the expected head, and on GitHub.com also chooses a method. The server checks the live pull
  request, marks it ready if necessary and merges only that head. A newer commit needs new evidence, not a
  retry against a different SHA. A Classic Git merge always creates a merge commit and also needs the
  reviewed base and the ownership epoch
  ([ADR 0026](../adr/0026-owner-initiated-in-portal-pull-request-merge.md)).

## Needs you

| State | Meaning |
|---|---|
| `needs_attention` | Something the owner can act on, such as missing evidence or a blocked piece. |
| `needs_auth` | Access has to be restored. |
| `needs_recovery` | The engine can't advance safely yet, usually because a write's outcome is unknown. |

The server returns a reason and the [available actions](../../src/server/slices/runs/states.ts) for each
run or piece; the portal offers only those. A plan decision belongs to one revision. Retry scope
matters: a failed reviewer does not need another implementation pass. Factory-managed runs accept
guidance on every retry, GitHub-managed runs only when the owner retries a piece or conflicts. A guided
conflict retry records a new attempt and keeps the earlier ones. The
[limits](runtime-capability-matrix.md#limits-and-recovery) apply per stage or attempt, and local and
remote Git failures are classified separately. [S10](diagrams/s10-needs-you.md) shows how decisions
are checked again before they are sent.

## The effect ledger

An owner command and a provider write have different identities. One command can cause several effects.
The [ledger](../../src/server/slices/runs/store/run-effects.ts) deduplicates each by
`(run_id, kind, subject)`:

1. Reserve the intent. Only the caller that moves it to `in_flight` may perform it.
2. Make the external call outside the transaction. Confirm success with a provider reference; record a
   known refusal separately from an unknown outcome.
3. Settle an unknown outcome from evidence, such as a marked comment, the pushed SHA, a matching pull
   request or a merge. A timeout does not mean the write failed.
4. Once a lookup proves that a write never happened, the engine can send it again, up to three attempts in
   all. A rate limit or a rejected token puts the effect back without using an attempt. Giving up on an
   unresolved effect records `failed` with a problem code ([M6](diagrams/m6-effect-ledger-entry.md)).

A restart by itself never repeats a write. Grant references, provider IDs and outcomes are stored
separately from the client that did the work. Job launches and artifact writes have their own records;
they are not rows in `run_effects`.

## Normalized run events

The [activity ingest](../../src/server/slices/runs/activity/) records observations from both runtimes and
the engine with a run ID, level, category, source and sequence. Read the snapshot before following the
run's stream. Sequences order events; a gap need not mean data loss. Lifecycle records, detailed
activity, measured costs and [telemetry](../telemetry.md) differ in retention and privacy rules
([S3](diagrams/s3-poll-event-log-live-update.md)).

## Bundled role packages

The [build](../../scripts/build-artifacts.mjs) copies the four packages in [agents/](../../agents/) to
`dist/agents/`. The [binding](../../src/server/slices/runs/runtimes/factory-managed/agent-binding.ts)
gives every factory-managed turn exactly one:

| Pass | Package |
|---|---|
| Plan, revise, correct or replan | `factory-planner` |
| Implement or fix a piece, or fix visual evidence | `factory-implementer` |
| Review a piece | `factory-reviewer` |
| Resolve conflicts | `factory-merger` |

The session also gets the chosen model and the
[factory tools](../../src/server/slices/runs/runtimes/factory-managed/factory-tools.ts) of its role.
Each turn records which package it used. Neither runtime receives the owner's agents, skills, plugins or
MCP servers ([ADR 0037](../adr/0037-two-execution-runtimes.md)).

## Stop

`stopping` ends new phase work. For local work the engine aborts the active turn and cleans the workspace.
For GitHub-managed work it can watch outstanding tasks but cannot promise that GitHub cancels them. A stop
does not delete the branch or pull request, and does not undo an external write. An uncertain write does
not hold up a stop, and **Recheck** is not offered afterwards, so check the repository yourself.
**Stop remote run** claims a mirrored run and stops it in one step; for a Classic Git mirror, choose
**Recover or retire run** ([S11](diagrams/s11-stop-and-recovery.md)).

## Restart

The engine marks interrupted effects as `uncertain` and checks what happened. A queued or running local
turn cannot survive a restart, and recovery records the interruption. Planning and piece work then wait
for the owner's retry. Conflict resolution starts its next automatic attempt by itself.

Saved results, such as a finished turn's commit, are evidence. The
[run store](../../src/server/slices/runs/store/store.ts) keeps cost and activity independently of the
session.

Only the installation that owns a run advances it. [Takeover](diagrams/s14-run-takeover.md) changes the
owner through the artifact branch. Never point two installations at one SQLite directory.

## Not built yet

[ADR 0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) proposes more
than the engine does today: a `queued` run state, `steer` and `answer` commands, and an `abandoned` effect
state. There is no runtime registry: dispatch tables pick the phase, and other engine and command code also
checks `workMode`. A stream for the whole factory is also a
[proposal](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md).
