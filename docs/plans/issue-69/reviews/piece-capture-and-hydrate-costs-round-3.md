# Capture and hydration review, round 3

The stop-time guard and missing-delta recovery address the previous findings, but recovery can still invent a stage cost after a task switch.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/costs.ts",
      "line": 66,
      "summary": "Missing-delta recovery skips an intervening checkpoint when its session has switched tasks.",
      "suggestion": "Find the preceding pass using both its current session ID and its checkpoints for the source, as live capture does. For example, if planning has 1 credit on task A, implementation has an A checkpoint with unknown credits and then switches to B, and review has cumulative A coverage of 4 credits, this loop skips implementation and fills review with 3 credits. The implementation boundary is unknown, so review must remain unmeasured rather than counting implementation usage again. Add a task-switch regression with partial source coverage."
    }
  ]
}
```
