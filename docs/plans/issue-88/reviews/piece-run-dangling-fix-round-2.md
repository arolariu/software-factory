# Review: hidden dangling-review fix, round 2

The restart and timeout handling is improved, but the successful recovery path
does not persist the new pull-request head, and the pass-two acceptance check
does not match the ordinary review policy exercised by the implementation.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 611,
      "summary": "A successful recovery can leave the run's persisted pull head at the pre-fix commit.",
      "suggestion": "Record the observed pull head when the recovery session ends before proceeding to conflict readiness, and add an integration test in which the hidden fix pushes a commit. On the clean path enterClean records the new head only in the conflict stage, while githubWatch returns early when that stage matches the live head, leaving the run's pull projection stale."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 567,
      "summary": "The pass-two acceptance case is not reached for an ordinary second review.",
      "suggestion": "Reconcile the pass-two acceptance check with the existing two-fix-round policy before changing behavior, and add an end-to-end test using real review rounds. After one follow-up, review pass 2 has roundsUsed=1, so its authoritative passLimitReached is false and it takes another ordinary fix instead of producing the requested hidden mention; the current recovery test seeds passLimitReached manually on round 1."
    }
  ]
}
```
