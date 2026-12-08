# Review: `merge-pass-ui` round 1

The normal merge-card flow is covered, but stale requests and run-state
transitions leave gaps in pass recovery and status visibility.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 253,
      "summary": "After an ambiguous failure, a definitive rejected retry never clears the pending pass, leaving the instructions and merge controls locked.",
      "suggestion": "Handle definitive retry rejections that establish no receipt exists, such as a changed head after the original request failed before admission. Release the pending request so the owner can edit and merge, and test that sequence."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 217,
      "summary": "An enhancement reply can overwrite instructions after the merge card disappears due to a run-state change.",
      "suggestion": "Cancel or invalidate the enhancement when the merge stage is left, not just when the page unmounts. Test a delayed reply across a transition to conflict validation."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 520,
      "summary": "A changed pass outcome disappears while its new head is being revalidated because status is rendered only inside the merge-ready card.",
      "suggestion": "Keep the latest pass's safe terminal status visible during conflict validation and recovery. Test a completed changed pass that moves the run to resolving_conflicts."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 260,
      "summary": "A successful pass receipt immediately clears the pending guard even if the following detail reload fails, leaving the stale merge and pass controls enabled during an active pass.",
      "suggestion": "Keep an accepted-pass guard or optimistic running state until a fresh detail confirms the pass, including when the reload fails. Test an accepted request followed by a failed detail read."
    }
  ]
}
```
