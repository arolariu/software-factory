# Review: Integrate the fallback into GitHub-managed review rounds

The integration satisfies the mention-first sequence, routes native findings through the existing fix pass, preserves the shared round limit, guards both current and persisted heads, and fails open for terminal API outcomes. One retry-policy gap remains: a deferred `429` or `503` review request does not apply GitHub's returned `retryAfter`, so the run can poll on its normal cadence instead of the provider-requested bounded backoff.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 298,
      "summary": "Deferred Copilot review requests return without scheduling the retryAfter supplied by a 429 or 503 response, so retries use the normal poll cadence and can ignore GitHub's backoff.",
      "suggestion": "Schedule deferred retries with requested.retryAfter, capped by the remaining Copilot review timeout, and add a test that verifies nextPollAt."
    }
  ]
}
```
