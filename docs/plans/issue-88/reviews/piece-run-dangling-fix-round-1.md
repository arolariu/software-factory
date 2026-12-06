# Review: hidden dangling-review fix

The hidden step uses the existing mention and task machinery, but its wait, restart, and submission handling do not yet meet the bounded recovery contract.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 623,
      "summary": "A competing Copilot session can hold the hidden pass indefinitely before a mention is reserved.",
      "suggestion": "Persist and enforce a deadline for the pre-submission wait. When another session never ends, record a safe failure and continue to the next review or merge readiness."
    },
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 576,
      "summary": "Repeated rate limits during uncertain-comment reconciliation prevent the recovery deadline from running.",
      "suggestion": "Enforce the deadline in the engine's reconciliation path as well: settle runs before this phase and a rate-limited marker lookup exits the tick before this timeout check."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 583,
      "summary": "A restart after reserving the session but before attempting the comment incorrectly fails an unattempted recovery.",
      "suggestion": "Distinguish a never-attempted reservation from an attempted effect reconciled as absent, and resume the former without issuing a duplicate write."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 608,
      "summary": "A crash between retiring a completed session and recording its outcome changes success into SESSION_MISSING on restart.",
      "suggestion": "Atomically retire the session and persist the terminal round outcome and activity so restart preserves the observed result."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 637,
      "summary": "Submitted state is not durably recorded in the round and can be lost when a comment is reconciled or the worker restarts.",
      "suggestion": "Persist a distinguishable submitted state when the effect is confirmed, including after reconciliation, rather than relying solely on a note written after mention returns."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 594,
      "summary": "An already successful session is recorded as timed out if the worker next observes it after the 30-minute deadline.",
      "suggestion": "Observe the task's terminal state before declaring a timeout, while retaining a bounded deadline for tasks that remain unfinished."
    }
  ]
}
```
