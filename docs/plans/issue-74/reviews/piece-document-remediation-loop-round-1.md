# Review: document remediation loop

The review contract describes the evidence and remediation flow, but its
failure-policy summaries conflict and the required coverage run does not pass.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "docs/architecture/runtime-capability-matrix.md",
      "line": 25,
      "summary": "The matrix says optional review read timeouts and errors fail open without qualification. This contradicts ADR 0012 and the implementation: once actionable findings have been recorded, a failed reread or timeout blocks for review retry instead. The runtime spec's timeout summary also omits that distinction.",
      "suggestion": "Qualify the matrix and runtime spec's failure summaries to distinguish the initial optional review read from rereading established actionable feedback, and align the sequence with that behavior."
    },
    {
      "severity": "medium",
      "path": "src/server/persistence/migrations.test.ts",
      "line": 306,
      "summary": "The required npm run coverage does not pass: two migration tests expect schema version 18 while migrate applies version 19. The separately run UI coverage also reported six failures across existing type-floor, run-launch and work-page tests.",
      "suggestion": "Resolve the failing tests in their appropriate scope and rerun the complete coverage command on the pinned Node version, preserving both server and UI coverage thresholds."
    }
  ]
}
```
