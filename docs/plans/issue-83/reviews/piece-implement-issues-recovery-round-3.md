# Review: implement-issues-recovery, round 3

The previous rounds' stale-filter and mixed-target UI defects remain fixed, and current Issues rows are no longer mislabeled by an incomplete Sync operation. One requirement remains unmet: an unsuccessful automatic operation can disappear entirely when the Issues snapshot itself reloads successfully.

## Finding

**Medium — terminal Sync failures can disappear after Issues recover.** The recovery classifier now ignores completed `partial` or `failed` operation states unless the Issues snapshot is still failed. That avoids a false load-error alert, but it also suppresses the required clear automatic-Sync failure reason and manual-retry guidance for an unsuccessful automatic operation.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 434,
      "summary": "A partial or failed automatic Sync is ignored when Issues reloads successfully, so the owner receives no terminal Sync failure reason even though the operation did not complete.",
      "suggestion": "Track operation failure separately from snapshot load failure. Keep recovered Issues visible without a load-error alert, but show a distinct safe automatic-Sync warning for unsuccessful terminal states and keep the manual Sync control available."
    }
  ]
}
```
