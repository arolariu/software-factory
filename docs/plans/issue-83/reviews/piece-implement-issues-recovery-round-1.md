# Review: implement-issues-recovery, round 1

The piece is scoped to the Issues page and shared Sync helper and preserves the existing Sync endpoint and operation polling. The review found two recovery-state defects and one missing acceptance-evidence item, so it does not meet every acceptance check yet.

## Findings

1. **Medium — a filter switch can recover the stale filter's snapshots.** `switchState` changes the recovery episode before the new loader result exists, while retaining `loader.data` from the old Open/Closed selection. The effect can classify those stale failed rows as failures for the new filter and start an unnecessary Sync.
2. **Medium — mixed repository outcomes can drop the automatic-Sync failure reason.** If one recovery target still reports `syncing`, the code suppresses an operation failure for another failed target. Once the syncing target settles, the exhausted marker for the failed target leaves only the raw load-error alert, without the required clear automatic-Sync reason.
3. **Medium — the required visual-state evidence is absent.** The implementation piece requires fixture-only screenshots or a concise visible-state description covering error, automatic syncing, recovered rows, and automatic failure. The current pull-request description and implementation comment do not provide that before/after evidence.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 527,
      "summary": "Switching Open/Closed creates a new recovery episode while loader.data still belongs to the previous filter, so stale failed snapshots can trigger an unnecessary automatic Sync.",
      "suggestion": "Associate loaded data with its issue-state episode and recover only after data for the current episode arrives, or clear/reject stale data before changing the episode and starting the new load."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 426,
      "summary": "A failed request or operation for one repository loses its terminal reason when another target remains syncing; after that target settles, the failed repository can show only the raw load alert.",
      "suggestion": "Track terminal outcome and retry exhaustion per connection, and show the failed connection's start or operation reason even while other repositories remain in progress."
    },
    {
      "severity": "medium",
      "path": "docs/plans/issue-83/plan.md",
      "line": 133,
      "summary": "The implementation did not include the required fixture-only screenshots or a visible-state description for error, syncing, recovered, and automatic-failure states.",
      "suggestion": "Attach fixture-only before/after screenshots to the pull request or add a concise state-by-state description of those visible UI transitions."
    }
  ]
}
```
