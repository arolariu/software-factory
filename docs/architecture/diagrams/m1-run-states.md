# M1 · Run states

**Question it answers:** which states can a run be in on any runtime, and what moves it from one to the next (run states proposed in ADR 0018)?

```mermaid
stateDiagram-v2
  state "planning (phase plan)" as planning
  state "awaiting_approval (phase plan)" as awaiting_approval
  state "filing (BYOC)" as filing
  state "working (implement or review)" as working
  state "waiting_for_merge (BYOC)" as waiting_for_merge
  needs_auth

  [*] --> queued : owner starts a run
  queued --> planning : work starts, the runtime plans
  queued --> working : work starts, no plan phase
  planning --> awaiting_approval : plan.ready
  awaiting_approval --> planning : owner requests changes
  awaiting_approval --> filing : owner approves, one PR per piece
  awaiting_approval --> working : owner approves, one PR per run
  awaiting_approval --> rejected : owner rejects, its effects settled
  filing --> working : every piece filed
  working --> waiting_for_merge : every movable piece waits for a merge
  waiting_for_merge --> working : a blocking PR merged
  waiting_for_merge --> ready_for_review : nothing left to start
  working --> resolving_conflicts : the work is ready; inspect mergeability
  resolving_conflicts --> needs_attention : conflict resolution fails
  needs_attention --> resolving_conflicts : owner re-launches conflict resolution
  resolving_conflicts --> ready_for_review : no conflicts, or conflicts resolved
  ready_for_review --> resolving_conflicts : additional pass changes the PR head
  ready_for_review --> working : a piece starts, or a retry
  working --> completed : every PR merged or closed
  ready_for_review --> completed : every PR merged or closed
  needs_recovery --> needs_attention : evidence shows the write failed
  stopping --> stopped : sessions ended, nothing in flight
  completed --> [*]
  rejected --> [*]
  stopped --> [*]
  failed --> [*]

  note right of queued
    Every run is created queued.
    GitHub-managed passes straight through.
  end note
  note right of resolving_conflicts
    This optional pre-merge stage is shared by runtimes.
    A clean pull request records a skipped outcome; a dirty
    pull request runs only through a declared resolver capability.
    A failure or timeout holds the run in needs_attention.
  end note
  note right of ready_for_review
    An owner-requested additional pass is a run-owned
    sub-operation, not a new state. One active pass blocks
    another pass and merge; merge remains explicit.
  end note
  note right of needs_auth
    Blocked on the owner. A blocker can open in any state
    except stopping and the terminal ones. The run shows the
    most urgent: needs_auth, then needs_recovery, then
    needs_attention. resume_state keeps the state the first
    blocker interrupted, and the run returns there when its
    last blocker closes. A retry may name another state:
    queued for a new factory-managed session.
  end note
  note left of stopping
    Any non-terminal state goes to stopping on the owner's Stop.
    Any non-terminal state except stopping goes to failed
    when the work item, repository or account is gone.
  end note
```

## Notes

The picture draws the forward path. Three kinds of move are in its notes instead of arrows from every state: into and out of the blocked states (`needs_auth`, `needs_recovery`, `needs_attention`), into `stopping`, and into `failed`. The [run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md#states-and-transitions) has the full table, with each move's trigger, guard, events and Needs you items.

Which states each runtime reaches:

| State | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| `queued` | Passes straight through (its probe never answers busy) | Waits for the task-session slot | Waits for room for the planner |
| `planning`, `awaiting_approval` | Yes: the plan commit on the draft PR | No: no plan phase | Yes: the planner session |
| `filing`, `waiting_for_merge` | No | No | Yes: pieces and their dependencies |
| `working` | Yes, phases `implement` and `review` | Yes, phase `implement` | Yes, while any piece moves |
| `resolving_conflicts` | Yes, before merge readiness | No current resolver capability | Capability-dependent |
| `ready_for_review` | After the last review round and conflict stage `skipped` or `resolved` | Once the draft PR is open | Every piece ready, merged or closed, one ready |
| `rejected` | Yes | No | Yes |
| `needs_attention`, `needs_auth`, `needs_recovery`, `stopping`, `stopped`, `completed`, `failed` | Yes | Yes | Yes |

- **Completed early.** On GitHub-managed a merge of the run's pull request ends the run in any phase, `planning` and `awaiting_approval` included (ADR 0012); the arrows show the usual path.
- **Changed from the runtime contract spec (Wave 2):** a blocker can open in any unblocked state except `stopping`, not only some; `stopping` goes only to `stopped`, never to `needs_auth` or `failed` (PR #22's R37); several blockers resolve by precedence; a retry from `needs_attention` or `needs_recovery` (a lost BYOC runner) may go to `queued`, `planning` or `working`; `completed` is also reached from `working` and `waiting_for_merge`.
- **Phases.** `planning` and `awaiting_approval` are in phase `plan`. `working` is `implement` or `review`; ADR 0019 says how a BYOC run with several pieces reports its phase.
- **Pre-merge ordering.** `resolving_conflicts` is an optional stage after review. Unknown mergeability polls within the copied deadline; a clean PR records `skipped`, and a repaired PR records `resolved`. Required-check evidence on a test merge stays bound to that exact base and test-merge pair. Neither failure nor timeout reaches `ready_for_review`.
- **Additional pass.** An unchanged or failed pass can leave the verified merge stage in place; any observed changed head re-enters conflict/check validation before merge readiness. See the [issue #96 decision](../../plans/issue-96/adr.md).
- **Guided re-launch.** A retryable failure allows the owner to request a fresh conflict attempt with optional guidance on the same run and PR. The intended success path revalidates before readiness; a further failure returns to `needs_attention`. See the [issue #76 decision](../../plans/issue-76/adr.md) and its open PR #81 review findings.
- **Pieces.** A BYOC piece has its own states (ADR 0019); its blocker holds only the piece, and the run is blocked only when every remaining piece is.
- State names are proposed in ADR 0018; event names such as `plan.ready` belong to ADR 0020.

## Sources

[ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [Run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md) · [Runtime contract spec](../../superpowers/specs/2026-11-29-runtime-contract-design.md#run-states-and-phases) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [M2 · GitHub agent-task states](m2-github-agent-task-states.md)
