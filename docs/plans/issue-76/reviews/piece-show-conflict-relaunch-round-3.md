# Review: expose guided conflict re-launch

The invalid-head recovery action is restored, and an unconfirmed submission
retains its request identity while the view remains mounted. Two recovery
cases still need attention.

## Verdict

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/ConflictRecovery.svelte",
      "line": 34,
      "summary": "A pending unconfirmed request overrides action availability, so a fresh read showing a resolving, stopping, stopped, or PR-less run still renders an enabled re-launch button. Cancel is disabled, and the card incorrectly says conflict resolution needs attention.",
      "suggestion": "Reconcile pending requests without presenting a submit-able re-launch in unavailable states. Cover a lost response followed by refreshed running, stopped, and missing-PR states in both views."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 46,
      "summary": "The unconfirmed request ID exists only in component state. Navigating away and back, or collapsing and reopening the compact view, loses it; a new submission uses a different ID even if the earlier accepted attempt has already failed, allowing an unintended additional attempt.",
      "suggestion": "Preserve or reliably reconcile unconfirmed request identity across view lifetimes before allowing a new request. Test navigation and compact-view remount after a lost response."
    }
  ]
}
```
