# Review: expose guided conflict re-launch

The accepted-submission refresh guard addresses the first round's stale-state
case, but recovery and unconfirmed submissions still need attention.

## Verdict

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 496,
      "summary": "Both views hide Recheck for PULL_HEAD_INVALID, although the server permits Recheck for this state and does not permit retry_conflicts. A run with a PR and an invalid recorded head therefore has no portal recovery action.",
      "suggestion": "Provide a safe recovery action for PULL_HEAD_INVALID in both views without restoring an unguided resolver launch for conflict failures. Add coverage for this state."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 142,
      "summary": "The stale-detail guard is set only after a successful response. If the server accepts a re-launch but its response is lost, the form remains enabled and another submission uses a new request ID. The compact view also remains vulnerable when its refresh fails.",
      "suggestion": "Handle an unconfirmed re-launch without allowing a new request from stale state, for example by preserving its request ID or requiring a reliable state reconciliation. Cover lost responses and failed refreshes in both views."
    }
  ]
}
```
