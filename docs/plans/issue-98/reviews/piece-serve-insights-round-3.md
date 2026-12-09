# Serve Insights review, round 3

Reviewed `5c21487` against the plan, decision, merge-base diff and round-two findings. Late-page reads now seek within each checked connection, with tests for both repository-filtered and unfiltered queries and for continuation across connection and repository boundaries. The time-window decision remains unresolved.

The prior review noted conservative cursor invalidation and selective-filter scans; the separately reviewed aggregation limitations remain outside this piece. Tests were not rerun in this review because dependencies were not installed; the fix session reported passing coverage, type checks and build.

```json
{
  "schemaVersion": 2,
  "pieceId": "serve-insights",
  "round": 3,
  "headSha": "5c214872113da5d91e6f100940e0601e4d623b29",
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
    }
  ]
}
```
