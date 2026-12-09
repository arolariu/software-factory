# Review: `refresh-feedback` round 3

The round-two scenarios now pass: overlapping transient reload failures retain
the reconciled snapshot, and a current poll returning 401 before the refresh
response prevents that snapshot from restoring the page. The new access guards
still miss two related error orderings: a superseded reload's 401 can be
ignored before a newer reload applies the snapshot, and an intervening access
failure can suppress a refresh's own 401.

The focused browser suite passed (79 tests), as did `npm run check` and an
isolated `npm run build`. Two additional temporary browser tests reproduced the
findings; they were not added to the repository.

```json
{
  "schemaVersion": 2,
  "pieceId": "refresh-feedback",
  "round": 3,
  "headSha": "a882e20d2614a058c2a842560c577a9a5fc2e0f0",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "RunsPage refreshes filtered conflict-held rows with at most four workers and reloads the overview; focused browser tests cover recovery and bounded concurrency."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "The new refresh snapshot and validity guards can ignore 401 responses in overlapping reads, leaving or restoring run details instead of showing the signed-out state."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The detail page retains guided conflict relaunch for held runs; browser tests cover unchanged and failed refreshes."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The merge control remains driven by the server action and pending-item DTO, and browser tests cover its appearance after a ready_for_review response."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Partial failures retain the overview and identify each run by repository, issue number and run ID; tests cover failures sharing an issue number."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 96,
      "summary": "After a successful refresh, its follow-up GET can be superseded by Retry. If that first GET returns 401 and the newer GET returns 503, the current-ticket guard ignores the 401 and the newer GET applies the retained snapshot, leaving run details visible instead of signing out.",
      "suggestion": "Handle authentication loss from overlapping reads without permitting an older authorized result to undo a newer access decision, and invalidate any affected refresh snapshot. Add a browser test with a superseded reload returning 401 before the newer reload fails transiently."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 139,
      "summary": "The validity check discards a refresh error before checking for AUTH_REQUIRED. If Retry returns 403 while the refresh POST is pending, it advances accessGeneration; a subsequent 401 from the POST is then ignored, leaving the old run details displayed instead of signing out.",
      "suggestion": "Process authentication failure safely even when the refresh result has been invalidated, while preventing stale successful responses from restoring access. Add a browser test with an intervening access failure followed by a refresh 401."
    }
  ]
}
```
