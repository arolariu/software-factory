# Piece `a-stop-contract` review — round 2

The legacy branch snapshot is now hydrated for an existing PR. Two stop-availability gaps remain: the live GitHub dependency is broader than Abandon requires, and a missing legacy PR prevents Abandon from stopping the run.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 191,
      "summary": "Draft and Close stops are blocked by branch lookup for legacy PRs even though those dispositions do not need a branch.",
      "suggestion": "Hydrate a branch only for Abandon. Draft and Close must persist and transition to stopping without branch-dependent provider I/O."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 194,
      "summary": "Abandon remains rejected when the associated legacy PR is already missing, so the run does not stop.",
      "suggestion": "Treat a verified absent PR as an already-satisfied cleanup precondition; allow the stop to persist with a nullable snapshot so the post-stop worker records the missing branch safely."
    }
  ]
}
```
