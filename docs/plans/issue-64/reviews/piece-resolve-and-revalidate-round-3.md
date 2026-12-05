# Review: bounded automatic resolution, round 3

The prior findings are fixed: unknown mergeability no longer posts a resolver
comment, attempt counts represent actual posted requests, active resolver
sessions finish before clean-head validation, and stale-head resets clear the
base evidence before reserving a counted retry.

One completed-session edge remains before the configured retry path can be
considered complete.

## Finding

When a resolver session ends successfully but the refreshed pull request is
still definitively conflicted, final revalidation returns without retiring the
attempt. Because the stage still holds the expected base SHA, the next tick
reuses the already-confirmed effect subject instead of reserving another
attempt. The run can then wait on a resolver session that will never be
created until the take-up or stage timeout expires, rather than making the
remaining bounded attempts.

Indeterminate GitHub mergeability should continue polling, but a confirmed
`conflicted` result after a terminal resolver turn should clear the attempt's
base evidence and enter `retryOrFail`.

## Acceptance checks

- Dirty main-target PRs receive an automatic resolver request: met.
- Resolved heads are mergeable, marker-free, ancestry-valid, and check-validated
  before merge readiness: met for successfully resolved heads.
- Unresolvable conflicts, timeouts, incomplete scans, and exhausted attempts
  halt: incomplete for a terminal resolver turn that leaves the PR dirty.
- Uncertain effects reconcile without duplicates, and stale/conflicted merge
  attempts do not call merge: met.
- Mocked coverage handles no-conflict, success, failure, retry, uncertainty, and
  timeout generally, but lacks the terminal-session/still-dirty case.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/conflicts.ts",
      "line": 137,
      "summary": "A completed resolver session that leaves GitHub mergeability conflicted returns without clearing expectedBaseSha, so the confirmed attempt is reused instead of reserving the next bounded retry.",
      "suggestion": "Keep polling indeterminate mergeability, but when final revalidation is definitively conflicted, route through retryOrFail to clear base evidence and permit the next distinct resolver attempt. Add a terminal-session/still-dirty regression test."
    }
  ]
}
```
