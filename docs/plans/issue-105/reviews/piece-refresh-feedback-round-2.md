# Review: `refresh-feedback` round 2

The round-one fixes address typed refresh errors, changed-held counts, and
unambiguous failure identifiers. The normal failed-reload fallback now displays
the returned detail, but two overlapping-read cases still break that fallback:
a later Retry can discard the reconciled snapshot, and a delayed refresh can
restore it after an intervening sign-out response.

The focused browser suite passed (76 tests), as did `npm run check` and an
isolated `npm run build`. Two additional temporary browser tests reproduced the
race conditions below; they were not added to the repository.

```json
{
  "schemaVersion": 2,
  "pieceId": "refresh-feedback",
  "round": 2,
  "headSha": "79cae5486a8025342517797fa8b9dad61482a7a5",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "RunsPage refreshes filtered conflict-held rows with at most four workers and reloads the overview; browser tests cover recovery and bounded concurrency."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "The normal detail fallback works, but overlapping reloads can discard the recovered DTO and an intervening 401 can be undone by the delayed refresh snapshot."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The detail page retains guided conflict relaunch for a held run; the focused browser tests cover the unchanged and failed refresh cases."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Merge remains driven by the server action and pending-item DTO; browser tests exercise its appearance after a ready_for_review response."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Partial failures retain the overview and report repository, issue number and run ID; tests cover failures sharing an issue number across repositories."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 89,
      "summary": "A later reload can discard a successful reconciliation: the first reload consumes the snapshot before its GET completes, while the still-enabled reload-warning Retry starts a newer GET without it. If both GETs fail, the newer load wins and the old conflict state remains despite the updated notice.",
      "suggestion": "Retain or apply the reconciled snapshot until a current reload can use it, without allowing stale reads to overwrite newer data. Add a browser test with a prior reload warning, a successful second refresh, an overlapping Retry, and failed GETs."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 96,
      "summary": "A delayed refresh can restore run details after an intervening 401: an already-running poll signs the loader out, then the successful POST supplies a snapshot and its follow-up GET's transient failure applies that snapshot, resetting signedOut.",
      "suggestion": "Invalidate pending refresh results when authentication or access is lost, and do not apply a snapshot obtained before that change. Add a browser test with an in-flight poll returning 401 before the refresh response and a subsequent transient GET failure."
    }
  ]
}
```
