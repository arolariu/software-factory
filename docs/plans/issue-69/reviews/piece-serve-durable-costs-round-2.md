# Durable cost projection review, round 2

The historical and cumulative fallbacks improve recovery, but two aggregate measurements can still disappear from reads.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/usage.ts",
      "line": 69,
      "summary": "A checkpoint for one pass suppresses later persisted cumulative usage for the same task.",
      "suggestion": "Retain a later provable cumulative session sample in the aggregate even when an earlier pass has a checkpoint, without assigning its unknown remainder to a stage. For example, a planning checkpoint of 2 credits and a later historical review sample of 4 credits currently project only 2 when the provider is unavailable. Cover partial checkpoint recovery and reconstruction."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/run-detail-model.ts",
      "line": 238,
      "summary": "The detail card drops known premium requests when their stage split is unknown.",
      "suggestion": "Expose and display the durable aggregate premium total separately from stage costs. For example, a stage with 1 request followed by a checkpoint with cumulative coverage of 3 and an unknown delta shows 1 in the detail card while overview reports 3. Test the detail model after reconstruction and repeated hydration without inventing a stage split."
    }
  ]
}
```
