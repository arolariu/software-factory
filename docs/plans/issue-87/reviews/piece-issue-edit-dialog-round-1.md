# Review: issue-edit-dialog, round 1

The dialog uses the shared AI controls and stages whole-item suggestions for
review, but several save and list-refresh paths need correction. The owner
waived visual evidence for the implementation retry. The browser tests exercise
focus restoration, but do not exercise Tab trapping, Escape, or a pending save.

```json
{
  "schemaVersion": 2,
  "pieceId": "issue-edit-dialog",
  "round": 1,
  "headSha": "db4bcc42a1ae25a461d8a24412b0ac4fe2ed9ec8",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "IssuesPage adds Edit only to open issue rows, and the dialog renders fields from the live descriptor."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The labelled native modal is prefilled, restores trigger focus and asks before discarding changed values."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "The immediate reload can restore stale rows; retries of definitive failures reuse failed request IDs, and unchanged or unavailable selections can prevent valid sparse saves."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Whole-item output is staged in a review section, applied explicitly and has a whole-draft undo."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Field controls keep independent busy, error, retry, cancellation and undo state; the dialog tests exercise field generation without changing a sibling."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "The owner instructed the implementation retry to proceed without the visual-evidence requirement."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 692,
      "summary": "A successful save can revert to the old issue in the list indefinitely. The server queues snapshot synchronization asynchronously, but the immediate reload clears rowsOverride and prefers an existing stale snapshot row over createdRows; a current snapshot does not trigger polling.",
      "suggestion": "Retain the returned issue as an overlay until a sufficiently fresh snapshot includes the update, and test a save where the first list read precedes synchronization."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssueEditDialog.svelte",
      "line": 111,
      "summary": "A definitive provider failure such as RATE_LIMITED is recorded as a failed effect, but retrying unchanged reuses its request ID. The backend returns the stored failure on every replay, so the offered retry cannot succeed even after the host recovers.",
      "suggestion": "Use a new request ID after a known definitive failure, while preserving the original ID for pending or uncertain outcomes; cover both cases."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssueEditDialog.svelte",
      "line": 104,
      "summary": "Removing and reselecting a label or assignee changes array order, so the dialog sends it as changed even when the selection is identical. The backend compares selections as sets and rejects the entire patch with NO_CHANGES, including any genuine title or body edit.",
      "suggestion": "Compare label and assignee selections as sets before computing dirty state and the sparse patch; test reordering alongside a real edit."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssueEditDialog.svelte",
      "line": 51,
      "summary": "An existing assignee absent from the host's current assignable options makes the entire form invalid even when only the title is changed. That assignee is not rendered as a checkbox, so the owner cannot remove it to unblock saving.",
      "suggestion": "Validate constrained selections when they are changed, and render existing unavailable selections so they can be explicitly removed. Test an unrelated sparse edit and removal."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 694,
      "summary": "Saving adds the edited row to createdRows, whose merge does not filter by the currently selected repository or checked connections. Switching scopes can therefore show an edited issue from a different repository, including after its access is no longer checked.",
      "suggestion": "Limit retained edited rows to the currently checked connections in scope and add a regression that changes scope or access after saving."
    }
  ]
}
```
