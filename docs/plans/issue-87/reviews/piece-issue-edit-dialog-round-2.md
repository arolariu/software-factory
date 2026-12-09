# Review: issue-edit-dialog, round 2

The fixes cover unordered selections, unavailable current choices, and the
tested stale-snapshot and scope cases. Two edge cases remain in the refresh
and retry handling. The owner waived visual evidence for the implementation
retry.

```json
{
  "schemaVersion": 2,
  "pieceId": "issue-edit-dialog",
  "round": 2,
  "headSha": "bec78bdda63588a578cb80306e5bf947edfde6f4",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Edit appears on open issue rows, and the live descriptor determines which fields are rendered."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The native labelled modal is prefilled, restores trigger focus and confirms unsaved discard."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "A later snapshot can leave an obsolete saved overlay indefinitely, and an uncertain retry cannot recover from a definitive stored failure."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Whole-item output is staged for explicit review and application, with undo restoring previous values."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Field generation has independent loading, retry, cancellation and undo; tests exercise field-local changes."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "The owner instructed the implementation retry to proceed without visual evidence."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 104,
      "summary": "The saved overlay is removed only when a snapshot contains exactly its revision. If another edit or closure occurs before the queued sync, the snapshot may skip that revision or omit the issue entirely; the stale overlay then persists indefinitely and polling never stops.",
      "suggestion": "Reconcile overlays using authoritative evidence that a snapshot was fetched after the saved update, including newer revisions and removal from the open list. Add regressions where the first refreshed snapshot skips directly to a later revision and where the issue closes."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssueEditDialog.svelte",
      "line": 131,
      "summary": "Once a save is uncertain, every subsequent failure preserves uncertain and the same request ID, even when replay returns a definitive stored failure such as RATE_LIMITED. For example, a lost rate-limit response is recorded as failed by the backend, but each retry returns that failure again and editing remains disabled.",
      "suggestion": "Recognize definitive terminal responses during replay and clear the pending ID so a fresh request can be made; retain the ID when the outcome remains pending or uncertain. Add a regression for a lost definitive response followed by replay."
    }
  ]
}
```
