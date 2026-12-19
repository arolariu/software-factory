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
    working --> working : authorized fix and independent review
    working --> resolving_conflicts : pieces ready
    resolving_conflicts --> ready_for_review : validated head
    ready_for_review --> resolving_conflicts : revalidate
  }
  awaiting_approval --> rejected : reject
  ready_for_review --> completed : merge observed
  active --> needs_attention : action required
  active --> needs_auth : access lost
  active --> needs_recovery : uncertain effect
  needs_attention --> active : eligible retry, successful recheck or piece choice
  needs_attention --> needs_attention : recheck still blocked or native feedback changed
  needs_attention --> stopping : owner stops
  needs_auth --> active : access restored
  needs_auth --> needs_attention : access restored with a pending piece decision
  needs_recovery --> active : reconciled
  active --> stopping : owner stops
  stopping --> stopped : work settled
  active --> failed : terminal failure
```

`active` groups phases; it is **not** a stored state. A return to that group
resumes the affected phase, not necessarily planning. Stop is also available from
eligible holds. The diagram omits compatibility states `filing` and `waiting_for_merge`.
`queued` can describe a task or turn, not a new run.
`PIECE_DECISION_REQUIRED` keeps the piece in review. Neither a poll nor a
generic retry or skip can release this hold. A fix request, explicit acceptance
or clear recheck returns to `working` only when no other blocker remains.
Changed native feedback replaces the decision with a review blocker. Only
**Retry review** can restart this piece, without restoring automatic fixes.
After a verified unchanged fix or a requested cycle, unresolved work returns
to `PIECE_DECISION_REQUIRED`. A clear review advances normally.

[Run types](../../../src/server/slices/runs/types.ts) · [Engine design](../../superpowers/specs/2026-11-29-run-engine-design.md) ·
[Owner actions](s10-needs-you.md) · [Merge decision](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
