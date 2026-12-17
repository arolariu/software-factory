# M2 · GitHub agent-task states

How should a GitHub task observation be interpreted before advancing a run?

```mermaid
flowchart TD
  Task["GitHub agent task"] --> Active["queued or in_progress"]
  Task --> Wait["waiting_for_user"]
  Task --> Done["completed or idle"]
  Task --> Error["failed, timed_out or cancelled"]
  Active --> Poll["Observe again"]
  Wait --> Attention["Check phase and owner actions"]
  Done --> Evidence["Read the expected PR, commit or document"]
  Error --> Attention
  Evidence -->|Valid result| Advance["Advance the phase"]
  Evidence -->|Missing or invalid| Recover["Wait, correct or hold as the phase permits"]
```

These are [provider states](../../../src/server/slices/runs/types.ts), not a second copy
of [run states](m1-run-states.md). A completed task is not proof that its plan
or verdict is valid, or that the pull request merged. See the [GitHub phases](../../../src/server/slices/runs/runtimes/github-managed/)
and [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md).
