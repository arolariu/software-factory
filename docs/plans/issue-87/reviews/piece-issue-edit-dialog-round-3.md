# Review: issue-edit-dialog, round 3

The recorded-failure replay now distinguishes terminal effects from pending or
uncertain outcomes. The refresh fix handles the tested complete-snapshot
cases, but still has reconciliation failures for partial snapshots and for
snapshots that do not prove they follow the saved update. Visual evidence was
waived for the implementation retry.

```json
{
  "schemaVersion": 2,
  "pieceId": "issue-edit-dialog",
  "round": 3,
  "headSha": "d76b496e6ebced2bf09b7c6571336f10b1e09213",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Open issue rows offer Edit and the live descriptor controls the rendered fields."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The prefilled labelled native modal restores focus and confirms unsaved discard."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "The recorded-failure retry is fixed, but saved overlays can still revert to stale data or poll indefinitely."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Whole-item suggestions are staged for explicit review and application, with undo."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Per-field assistance keeps separate busy, retry, cancellation and undo state."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "The owner waived visual evidence for the implementation retry."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 123,
      "summary": "A saved overlay cannot reconcile when the relevant open snapshot remains truncated. For a closed issue, removal requires a complete snapshot; for an open issue beyond the first ten pages, it requires the row in those pages. Polls repeatedly reload only those first pages and clear Load more results, so the overlay and polling persist indefinitely, repeatedly collapsing expanded details.",
      "suggestion": "Reconcile against authoritative evidence without treating a truncated page as complete, and retain or incorporate additional pages across polling. Cover a saved issue beyond the initial page limit and a closure in a large repository."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 123,
      "summary": "An absent row in a complete snapshot is treated as proof of closure even when that snapshot predates the saved issue. For example, an issue created and edited before the next snapshot can then close remotely; the old empty snapshot removes its overlay. An in-flight sync that read the issue open can subsequently publish the old row, and polling has stopped, leaving the closed issue visible indefinitely.",
      "suggestion": "Keep the closure overlay until a snapshot is known to incorporate a host read after the confirmed update and closure, rather than relying on absence alone. Test an older empty snapshot followed by an in-flight stale sync."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 115,
      "summary": "Matching revisions alone can discard a freshly saved overlay over an older snapshot. GitHub revisions are second-resolution updated_at values, so an edit made in the same second as the cached version can return the same revision despite changed fields. The equality shortcut then shows the old row and stops polling.",
      "suggestion": "Require evidence that the snapshot incorporates the update, not revision equality alone, and test a successful edit whose returned revision equals the baseline revision."
    }
  ]
}
```
