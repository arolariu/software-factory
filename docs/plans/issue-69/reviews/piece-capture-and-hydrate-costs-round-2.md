# Capture and hydration review, round 2

The tentative-task guard and historical recovery address the original scenarios, but stop-time capture and recovery of an existing incomplete checkpoint still lose attribution.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/engine.ts",
      "line": 239,
      "summary": "Stopping a run can checkpoint a tentative reused task as the new pass.",
      "suggestion": "Apply the same take-up protection used by progressOf before capturing stop-time usage. If an implementer has tentatively selected the planner's completed task but has not seen it working, stopping the run reads its newer cumulative usage here and attributes the delta to implementation even though the task may never have taken up that request. Add a stop regression for this scenario."
    },
    {
      "severity": "high",
      "path": "src/server/runs/costs.ts",
      "line": 37,
      "summary": "Historical recovery cannot fill a later checkpoint whose delta was unknown when it was first captured.",
      "suggestion": "After recovering a trustworthy earlier boundary, derive missing per-unit deltas from an existing later checkpoint's stored source coverage without overwriting newer measured values or accepting stale observations. For example, a planner sample of 1 credit and an already-persisted implementation coverage of 3 credits currently leave implementation usage null forever when provider access is unavailable, even though its 2-credit delta is provable. Extend the existing unavailable-access recovery test to assert the recovered later cost."
    }
  ]
}
```
