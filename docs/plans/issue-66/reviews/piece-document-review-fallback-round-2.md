# Review: Document the fallback behavior and failure policy

The round-1 documentation and observation findings are fixed, and the ADR, runtime spec, diagrams and glossary now describe the implemented mention-first fallback and owner merge gate. One timeout inconsistency remains in the uncertain-request reconciliation path: an observation rate limit can be scheduled past the persisted fallback deadline before reconciliation runs again.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/effects-runner.ts",
      "line": 220,
      "summary": "Reconciliation-time RATE_LIMITED errors are rethrown and scheduled by the engine without capping retryAfter to the persisted 30-minute fallback deadline, so an uncertain request can exceed the documented timeout.",
      "suggestion": "For request_copilot_review reconciliation, cap the scheduled retry at the effect deadline or mark the request timed out once the deadline is reached, and add a focused reconciliation regression test."
    }
  ]
}
```
