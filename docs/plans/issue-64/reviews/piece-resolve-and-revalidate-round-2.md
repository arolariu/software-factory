# Review: bounded automatic resolution, round 2

The three round-one findings are addressed: unknown mergeability polls without
a provider write, active resolver sessions are followed before clean-head
validation, and resolver failures no longer pre-consume the next attempt. The
existing success, timeout, marker, ancestry, check, uncertainty, and merge
guard tests continue to cover the main stage behavior.

One stale-head edge remains in attempt accounting.

## Finding

A stale pull-request head detected at merge time resets the conflict stage with
manual revalidation, but the store reset preserves the previous expected base
SHA. If the new head is conflicted, `requestResolution` sees a non-null base and
posts a resolver request without reserving a new attempt. After that request
fails, the base is cleared and a later request can increment the counter, so
the stage may issue more resolver requests than its copied three-attempt limit.

## Acceptance checks

- Dirty main-target PRs receive an automatic resolver request, and unknown
  mergeability does not: met.
- Resolved heads are ancestry-, marker-, check-, and mergeability-validated
  after the resolver turn ends: met.
- Unresolvable, timed-out, incomplete, and exhausted paths halt: the ordinary
  failure paths meet this, but the stale-head reset can bypass the attempt cap.
- Uncertain effects reconcile and stale/conflicted merge attempts fail closed:
  met, aside from the stale-head attempt accounting above.
- Mocked unit and integration coverage exercises the major resolver paths:
  met, with a missing stale-head dirty retry assertion.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/persistence/run-store.ts",
      "line": 310,
      "summary": "resetConflictStage preserves the previous expected base SHA, so a conflicted stale head can post a resolver request without incrementing attempts and later exceed the configured request limit.",
      "suggestion": "Clear expectedBaseSha on a stale-head reset while retaining manualRecheck, then verify that every non-revalidation resolver comment reserves and increments exactly one attempt. Add a stale-head test across the attempt ceiling."
    }
  ]
}
```
