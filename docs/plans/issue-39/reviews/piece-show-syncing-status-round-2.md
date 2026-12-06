# Review: `show-syncing-status`, round 2

The server and schema behavior meet the piece's acceptance checks, but the same two portal review findings remain: one shipped view does not re-read syncing status, and multi-repository aggregate freshness can hide active recovery.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/Workbench.svelte",
      "line": 107,
      "summary": "The Workbench displays syncing but does not poll or refresh the snapshot, so it can report progress indefinitely after Sync completes.",
      "suggestion": "Re-read list() while freshness is syncing and preserve list-version cancellation so obsolete responses cannot overwrite newer state."
    },
    {
      "severity": "medium",
      "path": "src/web/work/scope-sync.ts",
      "line": 104,
      "summary": "Aggregate shell freshness becomes synced or stale when any other repository has fetchedAt, even while another repository is syncing.",
      "suggestion": "Prioritize an active syncing state in aggregate freshness without discarding rows from cached current or stale repositories."
    }
  ]
}
```
