# M1 · Run states

Which states does a new issue run normally visit, and where can it wait?

```mermaid
stateDiagram-v2
  [*] --> active
  state active {
    [*] --> planning
    planning --> awaiting_approval : valid plan
    awaiting_approval --> planning : request changes
    awaiting_approval --> working : approve revision
    working --> ready_for_review : pieces ready, no conflicts
    working --> resolving_conflicts : conflicts or mergeability unknown
    resolving_conflicts --> ready_for_review : validated head
    ready_for_review --> resolving_conflicts : revalidate
  }
  awaiting_approval --> rejected : reject
  ready_for_review --> completed : merge observed
  active --> needs_attention : action required
  active --> needs_auth : access lost
  active --> needs_recovery : uncertain effect
  needs_attention --> active : retry or recheck
  needs_auth --> active : access restored
  needs_recovery --> active : reconciled
  active --> stopping : owner stops
  stopping --> stopped : work settled
  active --> failed : terminal failure
```

`active` groups phases; it is **not** a stored state. A return to that group
resumes the affected phase, not necessarily planning. Stop is also available from
eligible holds. A merge on the platform can complete a run from any live state
except `stopping`, but only when the engine reads the pull request. It skips most runs
that need attention or recovery until the owner rechecks or retries. If required visual
evidence is missing, the run is held instead. The diagram omits compatibility states `filing` and `waiting_for_merge`.
`queued` can describe a task or turn, not a new run.

[Run types](../../../src/server/slices/runs/types.ts) · [Run engine](../run-engine.md) ·
[Owner actions](s10-needs-you.md) · [Merge decision](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
