# Review: `reconcile-timeout` round 2

The round-1 deadline-expiry defect is fixed. Explicit refresh no longer
returns immediately when `expireConflict` records a timeout before provider
access opens or while access is opening; dispatch continues with the current
timeout-held run and invokes reconciliation in that same request. Ordinary
automatic ticks retain the previous early return.

The cumulative piece now satisfies all five acceptance checks. Clean,
validated pull requests recover to `ready_for_review`; genuinely conflicted
pull requests remain actionable; indeterminate reads remain unchanged; stage
and latest-attempt outcomes are updated together; repeated refreshes and
provider failures are safe; and merge remains gated by both the reconciled
state and the existing final live validation.

Focused server suites and `npm run check` pass. I found no blocking defects in
the reviewed commit.

```json
{
  "schemaVersion": 2,
  "pieceId": "reconcile-timeout",
  "round": 2,
  "headSha": "c6ec198abf96235ea83bb1cccef42512fb7913f0",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "engine.ts continues an explicit refresh after expireConflict at either deadline check, and engine.test.ts proves clean PR recovery in that same request before and during provider open."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Dirty PR evidence becomes an actionable failed conflict outcome; indeterminate mergeability leaves timeout state unchanged and creates no resolver attempt."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "conflicts.ts atomically aligns latest attempt and stage outcome, problem data, and expected head for resolved, failed, merged, and closed results."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Tests verify repeated refresh is stable and provider, visual-file, and settled-pull read failures preserve persisted conflict evidence."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Merge becomes available only after ready_for_review reconciliation; a recovered run merges in tests while executeMerge retains live head, target, evidence, check, and visual guards."
    }
  ],
  "findings": []
}
```
