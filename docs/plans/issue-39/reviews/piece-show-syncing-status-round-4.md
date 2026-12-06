# Review: `show-syncing-status`, round 4

No fixes have landed since round 3. The server snapshot and schema work remain correct, but the two portal acceptance gaps remain: the legacy Workbench never re-reads a syncing snapshot, and aggregate freshness can lose active Sync when another repository has cached data.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/Workbench.svelte",
      "line": 107,
      "summary": "Workbench shows syncing but does not poll the snapshot, so completed automatic recovery remains visually in progress until an owner manually refreshes.",
      "suggestion": "Re-read list() while freshness is syncing, preserve the existing list-version cancellation, and stop on current, stale or unavailable."
    },
    {
      "severity": "medium",
      "path": "src/web/work/scope-sync.ts",
      "line": 104,
      "summary": "Aggregate freshness reports synced or stale whenever another repository has fetchedAt, even while one scoped repository is actively syncing.",
      "suggestion": "Give syncing precedence in aggregate freshness while retaining available current or stale rows from other repositories."
    }
  ]
}
```
