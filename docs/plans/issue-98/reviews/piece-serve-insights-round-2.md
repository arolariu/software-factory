# Serve Insights review, round 2

Reviewed `ae3160c` against the plan, decision, merge-base diff and round-one findings. The container allowlist and real route tests are fixed, and changed snapshots now reject stale cursors. The time-window decision remains unresolved. Pagination stops after enough matches, but the continuation predicate does not seek past earlier runs in the scoped index.

The revision includes unrelated database writes, so cursors may be conservatively invalidated. Selective filters can still scan many candidates before finding a page. The previously reviewed aggregation provenance and window-candidate limitations remain outside this piece.

```json
{
  "schemaVersion": 2,
  "pieceId": "serve-insights",
  "round": 2,
  "headSha": "ae3160c012ea7067f5c9c21ae8f02929ee99d514",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "Insights still uses a rolling duration while Overview starts at its first calendar-aligned bucket; the approved plan specifies both behaviors."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The drill intersects model and stage on the same allocation, applies the bucket to the run total, and returns at most the requested limit."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "HMAC validation binds requester, range, repository, model, stage and bucket; tampering or changing the identity returns INVALID_REQUEST."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Real HTTP tests cover empty, unauthorized, invalid and successive pages, exclude another requester, and reject a changed snapshot."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/insights.ts",
      "line": 109,
      "summary": "The summary still uses a different effective time window from Overview.",
      "suggestion": "Resolve the conflict between the approved rolling-interval rule and the requirement to match Overview, then test the agreed boundary through the summary read without changing Overview behavior. For 7d at December 7 10:30 UTC, Insights starts November 30 10:30 while Overview starts December 1 00:00."
    },
    {
      "severity": "medium",
      "path": "src/server/persistence/run-store.ts",
      "line": 118,
      "summary": "Later drill pages still scan earlier scoped runs instead of seeking to the cursor.",
      "suggestion": "Make the keyset query seek on the full ordering key and test the actual amount of work for a late cursor. With the same index and IN predicate, SQLite's plan constrains requester_id and connection_id only; an in-memory fixture of 10,000 runs required approximately 140,100 VM steps to return the row after 09998, even with LIMIT 2. Thus traversing many pages repeatedly scans earlier entries despite stopping the projection after enough matches."
    }
  ]
}
```
