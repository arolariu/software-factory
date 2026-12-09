# Piece `b-post-stop-cleanup` review — round 3

The recovery changes address the earlier findings, but two state transitions still produce incorrect cleanup outcomes.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 259,
      "summary": "A newly discovered session that already failed is treated as unverified even when its task is terminal.",
      "suggestion": "Recognize a definitively identified failed, cancelled or timed-out task even if it was never observed running. When a pending GitHub-managed request has no sessionId and discovery first finds its new task already failed, progressOf records the task but leaves readMarker null; this condition marks termination unverified and permanently fails otherwise safe cleanup."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/stop-cleanup.ts",
      "line": 211,
      "summary": "A pull request closed during draft reconciliation can be reported as successfully drafted.",
      "suggestion": "Check the live pull request is still open when satisfying a draft effect, and report a closed, unmerged pull request as incompatible. If the initial read is open but the next read sees it closed and draft, current.draft alone makes cleanup succeed even though the plan requires a closed PR to be reported as not draftable."
    }
  ]
}
```
