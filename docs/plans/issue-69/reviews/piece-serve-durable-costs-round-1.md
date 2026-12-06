# Durable cost projection review

The projections consume checkpoints, but they can hide existing measurements and report incomplete usage as complete.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/usage.ts",
      "line": 48,
      "summary": "Previously persisted usage disappears when a historical run has no checkpoint and its source is unavailable.",
      "suggestion": "Preserve or locally backfill provably attributable run-session measurements. For example, a pre-migration run with one measured session and no checkpoint now returns null in detail, list and overview when hydration cannot open the provider, even though its SQLite session row still contains the measured usage. Add a restart test with unavailable access and an unambiguous persisted sample."
    },
    {
      "severity": "high",
      "path": "src/server/runs/usage.ts",
      "line": 49,
      "summary": "Known cumulative source usage is discarded when a reused task has no provable stage baseline.",
      "suggestion": "Retain the known cumulative amount in the aggregate without inventing a stage split or double-counting prior checkpoints. When an earlier pass lacks a checkpoint and a later Tasks API observation reports 4 credits, capture records sourceCoverage of 4 but a null stage delta; this projection reports no measured credits. Test aggregate and stage behavior after reconstruction and repeated hydration with an unknown boundary."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/usage.ts",
      "line": 47,
      "summary": "A checkpoint from an old task masks an unmeasured current task after a session switches sources.",
      "suggestion": "Include an unmeasured entry when the current sessionId has no matching checkpoint, while retaining checkpoints for earlier sources. If task A was measured and the same pass switches to task B before B reports usage, the current logic projects only A and reports zero unmeasured sessions, making a partial total appear complete. Cover this task-switch case in detail, list and overview tests."
    }
  ]
}
```
