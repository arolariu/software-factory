# Serve Insights review, round 1

Reviewed `a64076d` against the plan, decision and diff from `main`. Filter intersection and cursor signing are implemented, but the container build omits the new module, the selected window differs from Overview, and pagination can lose changing runs. The HTTP tests also stub the reads rather than exercising real successive pages and private-data isolation.

The approved plan specifies a rolling interval, while its same-window requirement conflicts with Overview's calendar-aligned calculation; that decision needs resolution. The previously reviewed aggregation provenance and historical-scan limitations remain outside this piece.

```json
{
  "schemaVersion": 2,
  "pieceId": "serve-insights",
  "round": 1,
  "headSha": "a64076d52c5f2256fbba0c667c40b6fb1c2d2b4b",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "Insights uses a rolling duration while Overview starts at its first calendar-aligned bucket; the container also excludes the new read module."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The visitor requires one allocation matching both requested dimensions, checks the run's fixed bucket, and retains at most limit plus one rows."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "HMAC validation binds the requester, range, repository, model, stage and bucket; invalid signatures or mismatched identities raise INVALID_REQUEST."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Route tests stub both reads and fabricate empty pages; they do not exercise actual signed pagination or private-owner isolation through HTTP. Mutable observations can also make later pages omit runs."
    }
  ],
  "findings": [
    {
      "severity": "high",
      "criterionIndex": 1,
      "path": "src/server/runs/module.ts",
      "line": 15,
      "summary": "The new read module is absent from the container build context.",
      "suggestion": "Add src/server/runs/insights-reads.ts to the .containerignore allowlist. That file excludes src/server/runs/** and only re-includes named files; Containerfile copies that context and runs npm run check, which cannot resolve this import when building the supported container."
    },
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/insights-reads.ts",
      "line": 58,
      "summary": "The summary uses a different effective time window from Overview.",
      "suggestion": "Resolve the plan's rolling-interval rule against the requirement to match Overview, then share the effective boundary without changing Overview. For 7d at December 7 10:30 UTC, the projection starts November 30 10:30 but Overview starts December 1 00:00, so the same selected range can report different credits. Cover a boundary case through the summary read."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/runs/insights-reads.ts",
      "line": 65,
      "summary": "A later page can silently omit runs observed after the first page.",
      "suggestion": "Keep a stable projection for the cursor or reject it when its underlying snapshot changes. The cursor freezes position.at, but each page queries current session rows; polling overwrites observedAt with the current time, so a not-yet-returned run whose session is observed again after page one is excluded by the frozen upper bound. Add a regression that updates a session between page requests."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/insights-reads.ts",
      "line": 69,
      "summary": "Each drill page aggregates every matching run before applying the cursor and limit.",
      "suggestion": "Use a bounded paginated projection that advances past the cursor and stops once enough matching runs are found, while preserving durable-usage and filter semantics. Currently even limit=1 invokes summarizeInsights over the entire scoped window, then discards earlier or excess rows; traversing many pages repeatedly processes the full history on the synchronous server."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/http/routes.test.ts",
      "line": 29,
      "summary": "The route tests do not verify real pagination or owner isolation.",
      "suggestion": "Wire actual Insights reads and a populated store into route tests. The current mocks return empty pages and manufacture a cursor and invalid-cursor error, so they cannot catch broken module wiring, real successive-page behavior, or private rows leaking through either endpoint. Assert returned run IDs across pages and exclusion of another requester's data."
    }
  ]
}
```
