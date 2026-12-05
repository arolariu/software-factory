# M2 · GitHub agent-task states

**Question it answers:** in each phase of a GitHub-managed run, which state of GitHub's agent task moves the run to which run state (run states and phases proposed in ADR 0018)?

```mermaid
stateDiagram-v2
  state "queued (passed straight through)" as queued
  state "planning (phase plan)" as planning
  state "awaiting_approval (phase plan)" as awaiting_approval
  state "working (phase implement)" as working_implement
  state "working (phase review)" as working_review
  state "ready_for_review (phase review)" as ready_for_review
  state "needs_attention (phase kept)" as needs_attention

  [*] --> queued : owner starts
  queued --> planning : assignment to Copilot confirmed
  planning --> planning : queued, in_progress, waiting_for_user
  planning --> awaiting_approval : idle or completed, with a plan commit
  planning --> needs_attention : failed, timed_out, cancelled outside, or no plan
  awaiting_approval --> planning : owner requests changes
  awaiting_approval --> working_implement : owner approves
  awaiting_approval --> rejected : owner rejects
  working_implement --> working_implement : queued, in_progress, waiting_for_user
  working_implement --> working_review : idle or completed, with new commits
  working_implement --> needs_attention : failed, timed_out, cancelled outside, or no commits
  working_review --> working_review : review pending, or fix task queued, in_progress, waiting_for_user
  working_review --> ready_for_review : no findings, last fix pass ended, or review skipped
  working_review --> needs_attention : fix task failed, timed_out or cancelled outside
  needs_attention --> planning : Retry, target plan
  needs_attention --> working_implement : Retry, target session
  needs_attention --> working_review : Retry, target session or review
  ready_for_review --> completed : PR merged or closed
  planning --> stopping : Stop
  awaiting_approval --> stopping : Stop
  working_implement --> stopping : Stop
  working_review --> stopping : Stop
  needs_attention --> stopping : Stop
  ready_for_review --> stopping : Stop
  stopping --> stopped : no task queued, in_progress or waiting_for_user
  rejected --> [*]
  completed --> [*]
  stopped --> [*]

  note right of planning
    waiting_for_user keeps the run state and raises a question item.
    idle is read like completed, as the end of a turn (assumption, Spikes 1 and 2).
  end note
  note right of needs_attention
    timed_out means GitHub ended the task at its time limit.
    cancelled outside means someone cancelled the task on GitHub, not the factory.
  end note
  note left of stopping
    A task cancelled after the factory's own Stop is expected and ends the stop.
  end note
```

## Notes

The whole mapping, by phase. Transition labels in the diagram name agent-task states (`queued`, `in_progress`, `completed`, `failed`, `idle`, `waiting_for_user`, `timed_out`, `cancelled`) or the owner's action. Every run is created in the run state `queued` (runtime contract); a GitHub-managed run passes straight through, because its probe never answers busy. The task state `queued` is GitHub's own queue and keeps the run where it is.

| Task state | Plan phase (`planning`) | Implement phase (`working`) | Review phase, fix pass (`working`) | `stopping` |
|---|---|---|---|---|
| `queued`, `in_progress` | stays | stays | stays | stays |
| `waiting_for_user` | stays; `question` raised | same | same | stays |
| `idle`, `completed` | `awaiting_approval` with a plan commit, else `needs_attention` (`PLAN_MISSING`); a revise pass that changed nothing returns to `awaiting_approval` (`PLAN_UNCHANGED`) | phase `review` with new commits, else `needs_attention` (`NO_CHANGES`) | the next round, or `ready_for_review` | `stopped` |
| `failed` | `needs_attention` (`TASK_FAILED`) | same | same | `stopped` |
| `timed_out` | `needs_attention` (`TASK_TIMED_OUT`) | same | same | `stopped` |
| `cancelled` | `needs_attention` (`TASK_CANCELLED_ON_GITHUB`) | same | same | `stopped` |

- **`idle`**: read as "Copilot ended its turn and accepts another `@copilot` comment", like `completed`. That reading is an assumption until Spikes 1 and 2 confirm it.
- **`timed_out`**: GitHub ended the task. Retry posts a `retry` comment, or assigns Copilot again if no pull request exists yet.
- **`cancelled` outside the factory**: someone stopped the task on GitHub. The run waits in `needs_attention` for Retry or Stop; it never treats that as the owner's Stop.
- Not task-driven, so not drawn: a refused assignment (to `needs_attention`, `ASSIGNMENT_REFUSED`); Stop while `queued`; the native Copilot code review fallback's unavailable, refused or 30-minute timeout path (safe warning, then existing readiness checks); a pull request merged at any time (to `completed`) or closed unmerged before `ready_for_review` (to `needs_attention`, `PULL_CLOSED`); `needs_auth`, `needs_recovery` and `failed`, which come from grants, uncertain effects and a lost issue or repository. [M1](m1-run-states.md) draws every runtime's run states.
- In `awaiting_approval` and `ready_for_review` no task of the run is active. A push by anyone moves the head: while awaiting approval, the plan revision is recorded again at the new head.
- Reason codes are proposed in the spec; the API spec fixes them.

## Sources

[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [GitHub-managed runtime spec](../../superpowers/specs/2026-11-29-github-managed-runtime-design.md) · [S5 · GitHub-managed run](s5-github-managed-run.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
