# Review: `show-syncing-status`

The server schema and null-item snapshot handling correctly distinguish a subsequent queued/running Sync from the first unavailable report. The scoped work pages poll syncing repositories and preserve cached stale/current rows. Two portal-status gaps remain.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/Workbench.svelte",
      "line": 107,
      "summary": "The Workbench displays syncing but never re-reads the snapshot, so progress can remain shown after the operation completes unless the owner manually refreshes.",
      "suggestion": "Poll list() while snapshot freshness is syncing, retaining list-version cancellation, and stop once the snapshot is current, stale or unavailable."
    },
    {
      "severity": "medium",
      "path": "src/web/work/scope-sync.ts",
      "line": 104,
      "summary": "A syncing repository is hidden from aggregate freshness whenever another repository supplies a fetchedAt value, causing the scope to report synced or stale while recovery is active.",
      "suggestion": "Give syncing precedence in aggregate freshness while retaining current/stale rows and the existing failed and stale handling."
    }
  ]
}
```
