# Review: persist-pass-action

The receipt fingerprint now handles reordered fields, but a concurrent retry
can still be rejected while its original request is admitted.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/module.ts",
      "line": 264,
      "summary": "A duplicate pass request is rejected if a merge queues while the original pass is reading the pull request, even though the original is then admitted.",
      "suggestion": "Coalesce an identical in-flight pass request before rejecting new requests during a merge, while preserving changed-body rejection and the active-merge guard for distinct requests. Test a delayed pass read, a queued merge, and a duplicate arriving before the first receipt exists; both pass requests should return the same receipt and create one history row."
    }
  ]
}
```
