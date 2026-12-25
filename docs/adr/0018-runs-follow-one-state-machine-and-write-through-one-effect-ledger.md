---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0010 point 5", "0005 point 8"]
amended_by: ["0029", "0030"]
---

# Runs follow one state machine and write through one effect ledger

A run is one work item on one connection, bound to one runtime, and every run on every runtime moves through the same states, which only the run engine changes, in the transaction that records the change as an event. Every write a run makes outside the factory goes through one effect ledger: reserved first, confirmed only by the platform's reference, and never repeated while its outcome is unknown. Owner operations carry a request id and are idempotent, retries are owner actions with a target, and stop is idempotent. After a restart the engine reconciles each run before it acts on it again. A work item has at most one active run, and a finished run is read-only history.

## Context

- [ADR 0037](0037-two-execution-runtimes.md) puts both execution modes behind one contract. The engine owns the lifecycle and effect reconciliation.
- An earlier runtime contract design (Wave 2) proposed the states, operations, Needs you kinds and effects provisionally, adding `decidePlan`, `retry` and `advance`.
- `main`'s first task engine (PR #13) reserved a command, claimed it once and confirmed it by evidence. A restart mid-effect meant `needs_recovery`, never an automatic retry. Migration v56 removed that engine; runs keep the same discipline.
- PR #22 built a run store, an effect ledger unique per run, kind and subject, and single-flight ticks, with rulings on stopping (R37, R68), attempts (R46, R78) and retries (R79, R91). Its planner and reviewer were factory-created cloud sessions, which the SDK refuses. Its ledger has no state for an effect given up unsettled (R86, R91), so its schema can only end one as `failed`.
- [PR #20](https://github.com/arolariu/software-factory/pull/20)'s portal shows a "Merge needed" item that the Wave 2 Needs you kinds lack.
- [ADR 0005](0005-how-the-parts-connect.md) (proposed) has the server compute state, actions and attention (point 2) and reserve every effect before making it (point 8).
- On 29 November 2026 the owner settled the run's binding and phases, and accepted one state machine, one event stream and one effect ledger per run as the default.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

The following rules describe the **target design**. Rules 1, 2, 8, 14, 17, 19 and 20 already
describe the code. These describe it in part: artifact writes have their own ledger (3), the `409`
has no link to the active run (6), the owner's Refresh also runs a tick (10), an abandoned effect
is stored as `failed` (12), an uncertain write for a piece blocks only that piece (13), and Stop
never sends reserved effects but leaves them reserved (16). For current transitions, holds,
stop semantics and receipts, use the [run engine guide](../architecture/run-engine.md).
The wire field remains `workMode`, runs start in `planning`, there is no `steer` or `answer`,
and `resolving_conflicts` precedes readiness. [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
proposes a shared event catalog.

### The run

1. A run MUST be one work item on one connection, bound at start to a single runtime via `workMode`. The runtime never changes (ADR 0037). _[settled]_
2. A run MUST work in the phases `plan`, `implement` and `review` as its runtime's capabilities allow (ADR 0037). _[settled]_
3. Each run MUST have one state machine, one event stream and one effect ledger, the same on every runtime, and every write it makes outside the factory MUST go through that ledger. _[default]_
4. The run states MUST be `queued`, `planning`, `awaiting_approval`, `filing`, `working`, `waiting_for_merge`, `ready_for_review`, `needs_attention`, `needs_auth`, `needs_recovery`, `stopping`, and the terminal `completed`, `rejected`, `stopped` and `failed`; every run is created `queued`. Only the run engine changes a state, through `RunHost.transition` and the spec's table, in the transaction that appends the `run.state_changed` event; listeners MUST hear of it only after the commit. _[proposed]_
5. A blocked run MUST show its most urgent open blocker: `needs_auth`, then `needs_recovery`, then `needs_attention`. `resume_state` keeps the state the first blocker interrupted, and the run returns there when its last blocker closes, unless a retry names another state. _[proposed]_
6. A work item MUST have at most one non-terminal run, enforced by a partial unique index; a second start MUST answer `409 RUN_ALREADY_ACTIVE` with a link to the active run. _[proposed]_
7. A run MUST copy its limits when it starts (`limits_json`: plan revisions, review rounds, pieces, timeouts); a change in Settings MUST NOT change a running run. _[proposed]_
8. A terminal run MUST be read-only. To try again the owner starts a new run, and the old one stays as history. _[proposed]_

### Operations

9. The owner operations are `start`, `decidePlan`, `steer`, `answer`, `retry` and `stop` (the adapter's `cancel`). Each MUST carry a `requestId`, and `(run_id, request_id)` is unique: a repeat MUST return the stored receipt, and the same id with another body MUST answer `409 REQUEST_ID_REUSED`. _[proposed]_
10. `decidePlan` and `retry` are owner commands. `advance` is the engine's internal tick, at most one in flight per run, scheduled by `next_advance_at`; it, `reconcile` and `probe` MUST NOT be owner operations. _[proposed]_
11. A retry MUST be an owner action with a target (`plan`, `piece`, `review`, `session` or `recheck`), offered only in the states the spec names, and MUST NOT perform a confirmed effect again. _[proposed]_

### Effects

12. An effect MUST be reserved before its write, unique per run (or draft, ADR 0014), kind and subject, and confirmed only by the platform's reference. Its states are `reserved`, `in_flight`, `confirmed`, `uncertain`, `failed` and `abandoned`. _[proposed]_
13. The factory MUST NOT retry a write whose outcome is unknown. An uncertain effect moves the run, or only its piece, to `needs_recovery`; a recheck looks for the factory's marker or the platform's reference, and only evidence settles it. Platform reads and polls MAY retry by themselves, with backoff; local host or workspace errors (such as locked files during workspace reset) MUST NOT retry indefinitely as platform provider errors—they retry over a small bounded count and then escalate to `needs_attention` (`WORKSPACE_ERROR`) with a sanitized, actionable note and owner recovery action ([ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) rule 23). _[proposed]_
14. An effect proven absent MAY be performed again under its subject, up to 3 attempts in all; then it fails with `PROVIDER_ERROR` (PR #22's R78). _[proposed]_
15. An unsettled effect whose target no longer matters (its piece retried after its pull request closed, R91; its run stopped or failed) MUST become `abandoned`, never `failed`, so the ledger keeps that its outcome is unknown. _[proposed]_

### Stop and restart

16. Stop MUST be idempotent. In one transaction the run becomes `stopping`, reserved effects fail (`RUN_STOPPED`) and open run-scoped Needs you items close; from then on the run MUST make no platform call except reads and the stop's own effects (PR #22's R68). It becomes `stopped` once every session has ended and no effect is in flight. What each runtime does on stop belongs to ADRs 0012 and 0030. _[proposed]_
17. After a restart the engine MUST reconcile each non-terminal run before it applies an owner operation to it: in-flight effects become uncertain and are rechecked; GitHub-managed re-reads its agent tasks and pull request; a factory-managed local session, which doesn't survive a restart, ends `failed` and the run needs attention. _[proposed]_

### Needs you and usage

18. Needs you MUST project outstanding decisions. Run-scoped items open and close with their run events. A grant renewal comes from Identity. Every item names its action and closes by an event. _[proposed]_
19. Usage MUST be recorded per session, cumulatively; a session without usage is unmeasured, never zero. _[proposed]_

### What PR #22 keeps

20. The re-cut of PR #22 MUST keep its run store, effect ledger and effects runner, poller and injection hardening, and MUST drop the planner's and reviewer's cloud sessions, and the `create_session` and `resume_session` effects. _[proposed]_

## Considered options

- **One state machine per runtime.** Rejected: duplicating the contract would split the portal, API and tests.
- **Automatic retries with backoff for writes.** Common and simple. Rejected: a write with an unknown outcome may have happened, so a retry can duplicate a comment, a work item or a pull request (PR #13 and PR #22 refuse it too).
- **Event sourcing, with the state rebuilt from events.** One source of truth and free history. Not chosen: every read pays a fold, and compacting `session.progress` (ADR 0020) would rewrite history.
- **A state row plus append-only events, written in one transaction.** The same guarantee with plain reads. Chosen.
- **Two runs per work item.** Compare runtimes side by side. Rejected: both would write to one work item and compete for its assignee; stop one, then start another.
- **Needs you as a queue that adapters write.** Rejected: it can drift from the run; a projection in the event's transaction can't.
- **Abandoned effects recorded as `failed`, as PR #22 does.** Rejected: `failed` claims the write didn't happen.

## Consequences

- **Good:** one list of states for the portal, the API and the tests; no write lost or made twice across retries, stops and restarts; everything that waits on the owner in one place.
- **Cost:** every effect kind needs a rule for the evidence that settles it; every state change writes the run, its event, its Needs you items and its change notices in one transaction; a follow-up after the end means a new run.
- **Risk:** an uncertain effect waits for the owner's Recheck, which can hold a run; a GitHub-managed run can stay `stopping` until its agent task ends if GitHub offers no cancel (ADR 0012's spike).
- **Implementation:** the [run engine](../architecture/run-engine.md)
  starts runs in `planning` and records abandoned effects as `failed` with a reason.
  [ADR 0029](0029-scheduled-jobs-on-the-artifact-branch.md) describes separate job effects.

## Diagrams

- [M1 · Run states](../architecture/diagrams/m1-run-states.md) · [M6 · Effect ledger entry](../architecture/diagrams/m6-effect-ledger-entry.md) · [S10 · Needs you](../architecture/diagrams/s10-needs-you.md) · [S11 · Stop and recovery](../architecture/diagrams/s11-stop-and-recovery.md)

## Amendments

- 2026-12-22: Five effect kinds are retired: `create_session`, `resume_session`,
  `create_issue`, `link_sub_issue` and `add_dependency`. No current code reserves them, and
  snapshots that contain them are rejected. Migration v56 blocks the upgrade only while one
  is `in_flight` or `uncertain` on an owned, unfinished run: the write may have changed GitHub
  and nothing could check it afterwards (rule 13), but the previous version can still settle it
  or stop the run. Otherwise v56 deletes every row of these kinds. That includes `reserved` ones,
  which were never sent, and those of finished runs and mirrored copies, which are never picked
  up again. The SQL constraint still lists the five kinds. Scheduled jobs keep their own effects
  and still look up issues by marker ([ADR 0029](0029-scheduled-jobs-on-the-artifact-branch.md)).

## References

- [Run engine](../architecture/run-engine.md) · [Glossary](../../GLOSSARY.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) · [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) · [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
- [issue runs](../architecture/README.md#plan-implement-review-and-merge) · PR #22, the run engine and rulings R37 to R97: https://github.com/arolariu/software-factory/pull/22
