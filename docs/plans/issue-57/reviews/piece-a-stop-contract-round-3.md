# Piece `a-stop-contract` review — round 3

The schema, persistence, idempotent receipt and read projection remain sound. The branch-hydration fix still makes a manual stop depend on live GitHub state more broadly than this piece's stop contract permits.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 191,
      "summary": "A legacy run cannot stop with Draft or Close while its PR branch cannot be read, despite neither action requiring a branch.",
      "suggestion": "Limit live branch hydration to Abandon, and let Draft and Close persist their stop request without provider I/O."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 194,
      "summary": "A legacy Abandon is refused when the live PR is already absent, preventing the run itself from stopping.",
      "suggestion": "Persist Abandon as selected even when a live lookup verifies the PR is gone; leave branch cleanup as an unavailable or no-op outcome for the later post-stop worker."
    }
  ]
}
```
