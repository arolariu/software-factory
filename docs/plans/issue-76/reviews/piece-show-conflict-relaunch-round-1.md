# Review: expose guided conflict re-launch

The portal displays bounded attempt history and submits optional guidance through
the new action. However, stale run data can re-enable an accepted re-launch,
and conflict failures still offer the old Recheck path that can launch another
resolver without guidance.

## Verdict

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunView.svelte",
      "line": 89,
      "summary": "After an accepted re-launch, the compact view clears busy before refreshing the run, so the stale failed detail immediately enables another re-launch while the first is running. A failed refresh leaves it enabled, and a fast failure can turn the extra click into another attempt.",
      "suggestion": "Keep re-launch unavailable after acceptance until a successful refresh establishes the current state; apply the same safeguard to the detail page when its post-action refresh fails. Add browser coverage for delayed and failed refreshes."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 325,
      "summary": "The new card is added alongside the existing conflict Recheck action in both views. For a still-conflicted PR, Recheck can post another resolver request without guidance rather than merely observe existing evidence, contrary to the approved replacement UX.",
      "suggestion": "Replace the conflict-failure Recheck action with the guided re-launch control in both views, retaining Recheck only for cases where it safely verifies existing evidence or resolves an uncertain operation. Cover a failed, still-conflicted PR."
    }
  ]
}
```
