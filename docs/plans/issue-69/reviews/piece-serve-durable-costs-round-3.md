# Durable cost projection review, round 3

The aggregate premium total is now exposed, but hydration can still replace a preferred measurement and switched sources can be assigned to the wrong overview period.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/usage.ts",
      "line": 57,
      "summary": "An SDK checkpoint can hide a persisted Tasks API measurement after hydration.",
      "suggestion": "Preserve Tasks API precedence when reconciling persisted session usage with checkpoints. A historical factory-managed session with 4 Tasks API credits and no checkpoint initially projects 4; if the Tasks API is unavailable and hydration captures 1 SDK credit for that same source, the checkpoint suppresses the persisted sample and the total falls to 1. Add a restart and repeated hydration test for this fallback."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/control-room.ts",
      "line": 512,
      "summary": "A switched task's earlier checkpoint is assigned to the current session's latest time bucket.",
      "suggestion": "Use the relevant source checkpoint's observation time for period and daily bucket attribution rather than the mutable session observation time. For example, when task A measured 2 credits outside the selected period and the same pass switches to task B with 3 credits inside it, both rows use B's timestamp and the overview reports 5 instead of 3. Cover switched sources across a period boundary and reconstruction."
    }
  ]
}
```
