# Aggregate Insights review, round 3

Reviewed `0b7224f` against the plan, ADR, merge-base diff and round-two findings. The resolver and reviewer provenance cases are addressed, but an automatic planner can still retain a stale model after a task switch. The window-bounded query finding remains unresolved; its storage tradeoff needs a decision.

```json
{
  "schemaVersion": 2,
  "pieceId": "aggregate-insights",
  "round": 3,
  "headSha": "0b7224ff5857c937964b2ec9e0ad2cf7b88f515b",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "The model projection can attribute an automatic planner's new task credits to a stale model from its prior task."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Measured run totals feed exactly one shared-classifier bucket and the summary, so bucket counts and credit totals reconcile."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Averages divide credits by measured runs and return null when no run is measured."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Resolver and reviewer attribution now checks provider provenance, but automatic planners with unresolved new tasks are not treated as Unknown."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "The unchanged correlated window probe still examines every scoped historical run, including those outside the selected window."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/insights.ts",
      "line": 25,
      "summary": "Automatic planners can attribute a new task's credits to the previous task's model.",
      "suggestion": "Handle provider-selected planners as well as other provider-selected roles. If an auto planner observes model A on an unmeasured task, then switches to a measured task that reports no model, progressOf leaves model A on the row but marks modelSource configured. sessionModel ignores that provenance for all planners, so the new checkpoint is attributed to A rather than Unknown. Add a task-switch regression while preserving explicitly configured planner models."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/persistence/run-store.ts",
      "line": 118,
      "summary": "The window probe still runs for every scoped historical run, even when no session is in the selected window.",
      "suggestion": "Resolve the scope-and-window indexing tradeoff and bound candidate discovery without a per-run historical probe. The previous review's zero-result fixture showed SQLite work growing from 24 to 2,400 instruction blocks as old scoped runs increased from 100 to 10,000; this query is unchanged. Add a large out-of-window fixture and verify candidate work as well as authorization and streaming."
    }
  ]
}
```
