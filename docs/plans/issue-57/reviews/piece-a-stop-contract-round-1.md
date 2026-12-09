# Piece `a-stop-contract` review — round 1

The request schema, route, idempotent stop receipt, durable disposition fields, read projection, migration registration, and focused tests are present. The implementation stays out of GitHub mutation and modal work reserved for later pieces.

One acceptance gap remains for runs created before this migration. Their stored pull requests have no `pull_head_ref`, because the migration adds the nullable column without backfilling it. If one of those runs is abandoned, the stop command persists a null `stop_pull_branch`, so the later cleanup piece cannot reliably delete the branch after the pull request disappears.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 196,
      "summary": "Abandon can be accepted without a durable branch snapshot for a legacy PR-backed run.",
      "suggestion": "Before accepting a PR disposition, obtain and persist the live pull request head branch when the stored run has no headRef, or reject Abandon until a branch snapshot is durably available."
    }
  ]
}
```
