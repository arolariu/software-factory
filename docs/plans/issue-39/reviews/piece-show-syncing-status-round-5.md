# Review: `show-syncing-status`, round 5

The earlier polling and cached-data precedence gaps are partly fixed. Two related cases still prevent active recovery from being shown or completed reliably.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/Workbench.svelte",
      "line": 127,
      "summary": "A failed background list request rejects from the detached call and schedules no next poll, leaving the Workbench stuck on syncing after a transient error.",
      "suggestion": "Catch polling failures and reschedule while the selected snapshot remains syncing and the request ticket is still current."
    },
    {
      "severity": "medium",
      "path": "src/web/work/scope-sync.ts",
      "line": 104,
      "summary": "When no repository has cached rows, an unavailable repository still masks another repository that is actively syncing because failure precedence is checked first.",
      "suggestion": "Give syncing precedence before failed and synced/stale aggregate branches while retaining all available rows."
    }
  ]
}
```
