# Review: `merge-pass-ui` round 2

The previous fixes cover the main reload and revalidation paths, but two
request-reconciliation cases can still leave the merge controls incorrect.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 273,
      "summary": "A failed CSRF read is treated as an uncertain pass submission even though no pass POST was sent, and a later ACTION_UNAVAILABLE retry leaves the merge controls locked.",
      "suggestion": "Distinguish failures before the pass POST from uncertain submission outcomes. Release the pending request when it could not have been dispatched, and cover a failed CSRF read followed by a capability change."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 103,
      "summary": "Any pass newer than the initial snapshot clears the accepted guard, even when it belongs to another request.",
      "suggestion": "Reconcile the receipt against the submitted pass rather than only its previous pass number. Test a stale tab where another pass completes before the submitted pass is admitted and the accepted response arrives after a poll showing the other pass."
    }
  ]
}
```
