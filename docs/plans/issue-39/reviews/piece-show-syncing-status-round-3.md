# Review: `show-syncing-status`, round 3

Review of the same submitted code still identifies two portal gaps. The server-side syncing variant and scoped repository banners are correct, but the legacy Workbench does not recover from syncing without owner action and aggregate shell freshness can mask active progress when another repository has cached data.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/Workbench.svelte",
      "line": 107,
      "summary": "Workbench has no re-read loop for a syncing snapshot, leaving completed automatic recovery visibly stuck in progress.",
      "suggestion": "Poll list() while snapshot freshness is syncing until it reaches a terminal freshness value, using the existing stale-response ticket."
    },
    {
      "severity": "medium",
      "path": "src/web/work/scope-sync.ts",
      "line": 104,
      "summary": "Scoped freshness ignores syncing whenever another connection has a fetchedAt timestamp, so top-level status understates active recovery.",
      "suggestion": "Make syncing take precedence over synced/stale aggregate labels while still collecting available rows from other connections."
    }
  ]
}
```
