# Aggregate Insights review, round 2

Reviewed `a8293f9` against the plan, ADR, merge-base diff and round-one findings. The revised query removes the global history sort, and bucket and average calculations still reconcile. Model provenance remains incomplete for provider-selected tasks, and the scoped query still does work proportional to all historical runs outside a narrow window.

```json
{
  "schemaVersion": 2,
  "pieceId": "aggregate-insights",
  "round": 2,
  "headSha": "a8293f9a4d3750b05ee7f6bf15b632a0f44eb8aa",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "A provider-selected task without model provenance can still inherit a configured or previous task's model, so its durable credits enter the wrong model and matrix rows."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Each measured run uses its single projected total for one shared-classifier bucket; bucket counts and credits reconcile with the summary."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The aggregate divides credits by measured runs and returns null for an empty denominator; the tests cover zero-credit and unmeasured runs."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Blank and auto models normalize to Unknown, but an unresolved provider-selected model can remain a non-auto configured or stale model and be reported as observed."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "Indexes and migration tests are present and avoid the global sort, but the correlated window probe still visits every scoped historical run, even for an empty narrow window."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/insights.ts",
      "line": 71,
      "summary": "Provider-selected task credits can still be attributed to an unverified configured or stale model.",
      "suggestion": "Use reliable provider-model provenance rather than the number of checkpoint sources alone. For example, a GitHub-managed resolver starts with the configured merger model and modelSource=configured; when its task reports usage but no model, the current code attributes those credits to that configured model although GitHub selects the model. Likewise, a task switch after an unmeasured old task may leave its model on the row with only one checkpoint. Preserve Unknown for unresolved attribution and test both cases."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/persistence/run-store.ts",
      "line": 118,
      "summary": "The window probe runs once for every scoped historical run, including runs with no in-window sessions.",
      "suggestion": "Bound candidate discovery by both scope and window rather than probing the entire scoped run history. The runs index has no window key and the correlated EXISTS performs a session index lookup for every matching run; in a zero-result fixture, increasing old scoped runs from 100 to 10,000 increased SQLite VM instruction blocks from 24 to 2,400. Add a large fixture dominated by out-of-window runs and verify bounded candidate work while retaining scoped access and streaming."
    }
  ]
}
```
