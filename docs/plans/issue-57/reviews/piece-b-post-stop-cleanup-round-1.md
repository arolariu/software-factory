# Piece `b-post-stop-cleanup` review — round 1

The post-stop worker covers the ordinary dispositions, but session termination and effect recovery have gaps that can cause unsafe or incorrectly reported cleanup.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/engine.ts",
      "line": 283,
      "summary": "Cleanup can run while a run's sessions are still active.",
      "suggestion": "Gate cleanup on verified session termination. When access is lost, endStopping marks active sessions inactive and transitions to stopped even though they may still be running; repository-only access can then close the PR or delete its branch. Preserve the stopped state but report a safe cleanup failure or wait for verifiable termination instead."
    },
    {
      "severity": "high",
      "path": "src/server/runs/stop-cleanup.ts",
      "line": 54,
      "summary": "Previously attempted merge or ready writes can disappear from the cleanup guard before their outcomes are settled.",
      "suggestion": "Keep uncertain prior writes distinguishable until they are safely resolved or abandoned for stop. The stopping tick reconciles an unmerged or still-draft PR by releasing the effect to reserved, which unsettled() excludes; cleanup can then close/delete the branch or report a draft as satisfied while the earlier timed-out merge or ready operation may still complete."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/stop-cleanup.ts",
      "line": 167,
      "summary": "Terminal PR-state shortcuts can leave interrupted cleanup effects unresolved.",
      "suggestion": "Reconcile or safely abandon outstanding close and draft effects before finishing cleanup for a missing, closed, or merged PR. For example, an uncertain draft effect followed by a missing PR returns success before perform() examines the effect; the terminal run is no longer scheduled and its ledger entry stays uncertain indefinitely."
    }
  ]
}
```
