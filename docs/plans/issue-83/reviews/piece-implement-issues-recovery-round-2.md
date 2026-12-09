# Review: implement-issues-recovery, round 2

The round-1 findings are addressed: loaded snapshot data is tied to the current scope and issue-state episode, mixed repository terminal reasons are retained per connection, and the pull-request comment includes fixture-only visible-state evidence. One presentation/state defect remains in the automatic recovery outcome, so this round does not meet every acceptance check.

## Finding

**Medium — a partial Sync can label successfully reloaded Issues as failed.** Recovery treats any non-completed operation as a failed target even when the subsequent Issues snapshot is current. The UI can therefore display recovered issue rows together with `Could not load issues for ...` and the manual retry text. This conflates the overall multi-source Sync result with the state of the Issues snapshot the owner sees.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 434,
      "summary": "A partial or failed multi-source Sync marks a target terminally failed even when the Issues snapshot reload is current, so recovered rows are shown alongside a false Could not load issues alert.",
      "suggestion": "Track snapshot failure and operation incompleteness separately. When Issues are current, do not render a load-failure alert for that target; show only an appropriately scoped Sync warning, or omit it if this page cannot act on the failed source."
    }
  ]
}
```
