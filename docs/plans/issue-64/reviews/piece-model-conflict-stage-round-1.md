# Review: model the optional conflict stage

The piece establishes the shared state, persisted stage record, copied limits,
pure mergeability policy, capability declaration, pre-merge routing, tests, and
state documentation. Clean pull requests skip the stage without changing the
head, while dirty and indeterminate pull requests remain outside merge
readiness. Resolver execution and merge-action changes remain correctly outside
this piece.

## Findings

1. **Medium — existing merge-ready runs bypass the new gate.** Migration 15
   preserves active `ready_for_review` rows but does not backfill a skipped or
   running stage, and the engine dispatches `ready_for_review` runs directly to
   the merge watcher. Runs already waiting for merge at upgrade therefore never
   pass through `resolving_conflicts`.
2. **Low — a failed stage can name an obsolete head.** `startConflictStage`
   returns the existing row, so a later failure writes its original
   `expectedHeadSha` instead of the currently observed pull-request head. A
   branch change between indeterminate polls can leave misleading evidence for
   timeout, unsupported-target, or missing-capability failures.

## Acceptance checks

- Clean and checks-only states skip and reach `ready_for_review`: met for newly
  completed runs.
- Conflict, blocked/check-failing, and indeterminate mergeability remain
  distinct: met.
- Unknown mergeability and missing resolver capability do not become success:
  met.
- The migration preserves existing data and tests the new stage record: met,
  but its upgrade path leaves existing active merge-ready runs outside the new
  lifecycle gate.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/persistence/20261204204000-runs-conflict-stage.sql",
      "line": 61,
      "summary": "Existing active ready_for_review runs are preserved without a conflict-stage record or a transition through resolving_conflicts, so they can bypass the new pre-merge gate after upgrade.",
      "suggestion": "Backfill or transition eligible nonterminal merge-ready GitHub runs into the conflict stage during migration, while leaving unrelated and terminal historical runs unchanged; add an upgrade-path test."
    },
    {
      "severity": "low",
      "path": "src/server/runs/github-managed/conflicts.ts",
      "line": 13,
      "summary": "The failure path can persist the conflict stage's original expected head instead of the pull-request head observed on the failing tick.",
      "suggestion": "Record pull.headSha when marking the stage failed and add a repeated-poll test where the pull-request head changes before timeout or capability failure."
    }
  ]
}
```
