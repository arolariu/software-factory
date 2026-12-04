# Review: bounded automatic resolution

The resolver implementation adds a dedicated provider session, binds requests
to the default-branch and pull-request heads, validates ancestry, scans
complete changed-file evidence for conflict markers, revalidates checks, and
guards the owner merge path. Recovery rechecks and stale-head transitions are
also present. The review found three issues in resolver orchestration that can
mis-handle writes or the configured attempt bound.

## Findings

1. **Medium — indeterminate mergeability triggers a write.** GitHub's
   `indeterminate` classification reaches the resolver request path. The stage
   should poll without posting an `@copilot` comment until the deadline.
2. **Medium — the configured limit posts too few attempts.** A failed attempt
   increments the stored count before the next resolver request is posted, so a
   limit of three permits only two resolver sessions.
3. **High — a live resolver can be retired while it may still push.** A
   transiently clean PR is validated before the active resolver session is
   followed to completion, so a later resolver commit can land after the run
   becomes merge-ready.

## Acceptance checks

- Dirty main-target PRs receive an automatic resolver request: the ordinary
  dirty path is implemented, but indeterminate state incorrectly receives one
  too.
- Resolved heads are ancestry-, marker-, check-, and mergeability-validated:
  implemented, but currently possible before the resolver session ends.
- Unresolvable conflict, timeout, incomplete scan, and exhausted attempts halt:
  incomplete, because attempt accounting exhausts the limit early.
- Uncertain effects reconcile and merge guards fail closed: the idempotent
  reconciliation and final conflict checks are present.
- Mocked no-conflict, success, failure, retry, uncertainty, and timeout tests
  exist, but the missing edge cases above are not covered.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/conflicts.ts",
      "line": 216,
      "summary": "Indeterminate mergeability falls through to requestResolution and posts an automatic Copilot write while GitHub is still computing mergeability.",
      "suggestion": "Return and continue polling for an indeterminate state, enforcing only the copied stage deadline, without posting a resolver request or requiring resolver capability."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/conflicts.ts",
      "line": 65,
      "summary": "retryOrFail consumes a future attempt count after each failure, so a three-attempt limit results in only two posted resolver requests.",
      "suggestion": "Keep attempts as the number of resolver requests actually posted, increment only when a new request is reserved, and fail after the third posted request completes unsuccessfully."
    },
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/conflicts.ts",
      "line": 190,
      "summary": "A PR that becomes transiently clean is validated and made merge-ready before its active resolver session ends, allowing the resolver to push later commits after validation.",
      "suggestion": "Follow any active resolver session to a terminal turn before entering clean-head revalidation, regardless of the live mergeability snapshot."
    }
  ]
}
```
