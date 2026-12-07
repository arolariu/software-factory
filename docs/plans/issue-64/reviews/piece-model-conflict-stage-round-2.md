# Review: model the optional conflict stage, round 2

The fixes from round 1 now route existing eligible GitHub-managed
`ready_for_review` runs through `resolving_conflicts`, copy fresh three-limit
and 30-minute stage timing, schedule the runs immediately, and preserve the
current pull head when a later poll fails. The repeated-poll timeout test and
the migration upgrade test cover the original head-evidence and bypass
problems.

## Acceptance checks

- Clean and checks-only states skip the stage and reach merge readiness without
  changing the pull-request head: met for ordinary valid pull evidence.
- Dirty or non-mergeable, blocked/check-failing, and unknown mergeability remain
  distinct: met.
- Unknown mergeability and a missing resolver capability do not become success:
  met.
- Migration preserves existing data and creates the new stage: a malformed
  historical pull-head row can still violate the new stage constraint during
  migration, so this remains incomplete.

## Finding

The original `runs` schema permits a merge-ready row with no recorded pull
evidence and does not bound `pull_head_sha`. The backfill only excludes `NULL`.
An empty or overlong head therefore reaches the `run_conflict_stages` insert,
where its length check aborts migration 15. A `NULL` head avoids the insert but
also stays `ready_for_review`, bypassing the new gate.

Eligible historical rows should pass only when all pull evidence needed by the
stage is valid. Malformed or missing evidence should become a safe attention
state rather than remain merge-ready or abort the upgrade. A test should cover
`NULL`, empty, and over-200-character heads without affecting another runtime.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/persistence/20261204204000-runs-conflict-stage.sql",
      "line": 82,
      "summary": "The migration aborts for empty or overlong historical pull heads and leaves NULL-head GitHub runs merge-ready, so malformed pre-upgrade evidence can bypass or block the new stage.",
      "suggestion": "Backfill only heads satisfying the stage length constraint and move malformed or NULL-head GitHub merge-ready rows to a safe needs_attention state with safe activity. Add migration tests for NULL, empty, and over-200-character heads while proving other runtimes are unchanged."
    }
  ]
}
```
