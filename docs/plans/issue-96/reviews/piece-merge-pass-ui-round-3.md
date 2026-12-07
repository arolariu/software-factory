# Review: `merge-pass-ui` round 3

The normal flow and the reported CSRF and stale-tab cases are covered, but an
ambiguous submission can still leave the merge card locked indefinitely.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 279,
      "summary": "An ambiguous pass POST followed by a persistent ACTION_UNAVAILABLE retry leaves the instructions and merge controls locked even when no pass was admitted.",
      "suggestion": "Provide a safe way to reconcile a rejected retry with the original request before releasing the guard. Cover a POST that fails before admission, followed by disabling the pass capability and repeated ACTION_UNAVAILABLE retries; the owner must regain editing and merge controls without risking a duplicate in-flight pass."
    }
  ]
}
```
