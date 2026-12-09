# Review: `reconcile-timeout` round 1

The piece establishes a refresh-only reconciliation path, keeps automatic
ticks separate, avoids workflow approvals during observation, and commits
attempt/stage corrections together. The tests cover clean and conflicted pull
requests, indeterminate state, provider-read failures, Stop races, settled
pull requests, final mergeability rechecks, idempotency, and merge execution.

One blocking boundary case remains. `advanceOne` returns immediately after an
explicit refresh expires a running conflict stage, so that request records the
timeout without reading the live pull request. The clean-PR recovery then
requires a second refresh. The same early return applies when the deadline
passes while provider access is being opened. This means acceptance criterion
1 is not satisfied for every expired timeout presented to `POST /refresh`.

The other acceptance checks have solid coverage: a genuinely conflicted pull
stays actionable, indeterminate evidence is a no-op, stage and attempt
outcomes are aligned, failed reads preserve persisted evidence, repeated
refresh is idempotent, and merge remains subject to the existing live
head/evidence/check guards.

```json
{
  "schemaVersion": 2,
  "pieceId": "reconcile-timeout",
  "round": 1,
  "headSha": "069039d82e51fac4631c00b91cc36c7ce5c838c7",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "engine.ts lines 522 and 529 return from advanceOne immediately after explicit refresh causes timeout expiry, so that request does not invoke live reconciliation."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "engine.test.ts covers dirty GitHub state and indeterminate state: conflicts remain actionable and incomplete evidence creates no resolver attempt or state recovery."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "conflicts.ts uses transactions to align the latest attempt and stage for resolved, failed, merged, closed, and consistency-repair outcomes."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "engine.test.ts verifies a second refresh is stable and provider/visual-read failures retain the prior stage and attempt."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Recovery reaches ready_for_review and a test merges successfully; executeMerge still rechecks live head, conflict evidence, mergeability, target, checks, and visual evidence."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/engine.ts",
      "line": 522,
      "summary": "A refresh that crosses the conflict deadline records the timeout and returns before reconciling the now-expired stage, leaving a clean PR blocked until another refresh.",
      "suggestion": "After expireConflict succeeds during an explicit refresh, continue through opening and dispatch so reconcileConflictTimeout runs on the newly timeout-held run. Keep the early return behavior for ordinary automatic ticks, including the post-open expiry check."
    }
  ]
}
```
