# Run engine

The [engine](../../../src/server/slices/runs/engine/engine.ts) coordinates work independently of
the browser. This guide follows the running code. [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
describes a broader proposed engine, including a queued run state, a generalized
command interface and an `abandoned` effect state. Those are not current wire values.

## States and transitions

[Shared constants](../../../src/shared/slices/runs/constants.ts) define the persisted vocabulary.
[M1](../../architecture/diagrams/m1-run-states.md) shows the common path.

| Stage | Evidence required to advance |
|---|---|
| `planning` | A linked PR and validated plan documents. The planner can correct an invalid plan; unresolved problems need attention. |
| `awaiting_approval` | The owner decides the latest revision. Approval creates the pieces and enters `working`; changes return to planning; rejection ends the run. |
| `working` | Each piece needs its prerequisites, implementation, review and any necessary fixes. Pending checks wait; blockers can require a decision. |
| `resolving_conflicts` | Check the PR against its base and validate any resolution. A change of head can invalidate earlier evidence. |
| `ready_for_review` | The factory waits for a merge. This is neither a GitHub approval nor a command to merge. |
| `completed`, `rejected`, `stopped`, `failed` | Terminal. Post-run observations may still finish; they do not restart execution. |

`filing` and `waiting_for_merge` remain representable for compatibility. Today's
approved, single-PR issue runs enter `working` directly without filing sub-issues.
The [shared piece context](../../../src/server/slices/runs/piece-context.ts)
runs only plans in the current schema, on both runtimes. The
[legacy upgrade](../../../src/server/slices/runs/legacy-upgrade.ts) rewrites
older plans and verdicts at startup, before any run advances. It keeps the
approval and its dates, adds no path limits and records no check results. An
owned GitHub-managed run that waited only because its plan was v1 resumes; no
other run changes state. If an approved plan still can't be read, the run needs
attention. This includes a v2 plan from another installation that lacks any
field, for example because it was shortened to fit a large snapshot.

## Plan and review documents

The [path builders](../../../src/server/slices/runs/runtimes/github-managed/documents.ts)
resolve files under `docs/plans/issue-<number>/` in the **target** repository.
These are not Software Factory ADRs or the design files in this directory.

| File | What the engine checks |
|---|---|
| `plan.md` | [Plan v2](../../../src/server/slices/runs/instructions/plan-v2.ts): required Markdown sections and a trailing JSON block tied to the issue. Pieces have target paths, acceptance checks, verification steps and dependencies. |
| `adr.md` | Context, decision, alternatives and consequences. A plan without its companion ADR is incomplete. |
| `reviews/piece-<id>-round-<n>.md` | [Verdict v2](../../../src/server/slices/runs/instructions/verdict-v2.ts): piece, round, reviewed head, evidence per acceptance check, findings and verdict. A completed session is not a valid verdict by itself. |

Both JSON blocks are capped at 32 KiB. The
[instruction blueprints](../../../src/server/slices/runs/instructions/blueprint.ts)
and validators are shared; the runtime decides how to deliver instructions,
obtain the files and verify the changed paths. Keep examples and limits with
the validators rather than maintaining a second schema in prose.

## Owner commands

[Routes](../../../src/server/slices/runs/routes.ts) validate requests against the
[shared schemas](../../../src/shared/slices/runs/schemas.ts). The [command handler](../../../src/server/slices/runs/commands/commands.ts)
checks ownership, state and input. Start uses `startRequestId`; plan decisions,
actions and merge requests use `requestId`. Replays are checked against receipts.
Stop is state-guarded. Do not assume every operation accepts the same request body.

For an in-portal merge the owner chooses a method and confirms the expected head.
The server checks the live PR, marks it ready if necessary, and attempts the merge
only for that head. A newer commit needs new evidence, not a retry against a
different SHA. See [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md).

## Needs you

`needs_attention` covers actionable problems, including missing evidence or a
blocked piece. `needs_auth` requires re-establishing access. `needs_recovery` means
the engine cannot yet safely advance. Check [available actions](../../../src/server/slices/runs/states.ts)
before offering a retry, skip, recheck or stop. Retry scope matters: a reviewer
failure need not cause another implementation pass.

The [limits](../../architecture/runtime-capability-matrix.md#limits-and-recovery)
apply per stage or attempt. Local repository failures and remote Git failures are
classified separately. An owner-guided conflict retry records a new attempt without
discarding the previous attempts.

## The effect ledger

An owner command and a provider write have different identities. One command can
cause several effects. The [ledger](../../../src/server/slices/runs/store/run-effects.ts)
deduplicates each by `(run_id, kind, subject)`:

1. Reserve the intent. Only the caller that moves it to `in_flight` may perform it.
2. Make the external call outside the transaction. Confirm success with a provider
   reference; record a known refusal separately from an unknown outcome.
3. Reconcile uncertainty from upstream evidence. For example, look for a marked
   comment, the pushed SHA, a matching pull request or a merge. Do not infer that
   a write failed because the caller timed out.
4. A safe release allows a new attempt; deferral for a pre-execution refusal does
   not consume an attempt. Abandoning an unresolved effect records `failed` plus
   a problem code. See [M6](../../architecture/diagrams/m6-effect-ledger-entry.md).

Job launches and artifact writes have their own persistence paths. They are not
rows in `run_effects`.

## Stop

`stopping` ends new phase work. For local work the engine aborts the active turn
and cleans the workspace. For cloud work it can observe
outstanding tasks; it cannot promise immediate remote cancellation. A stop
does not delete an existing PR or undo an external write.

## Restart

The engine recovers interrupted effects as `uncertain` and checks what happened.
A queued or running local turn cannot survive a process restart: recovery records
the interruption and makes the appropriate retry or attention path available.
Persisted results, such as a completed turn's commit, are evidence for reconciliation.
The [run store](../../../src/server/slices/runs/store/store.ts) also keeps cost and
activity records independent of the live session.

Only the owning installation advances a run. [Takeover](../../architecture/diagrams/s14-run-takeover.md)
changes ownership through the artifact branch. Do not point two installations
at a shared SQLite directory.

## Extension points

The proposed [runtime contract](2026-11-29-runtime-contract-design.md) would move
adapter dispatch behind a registry and expose capability-specific operations.
A factory-wide event hub would provide cross-run notifications. Neither is
required for the existing engine.
