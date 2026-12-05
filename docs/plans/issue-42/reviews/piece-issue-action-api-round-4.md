# Review: issue-action-api, round 4

## Scope

This final round reviews the authenticated action endpoint after all prior fixes, including live replay permissions, idempotent receipts, snapshot safety, scoped label updates, partial-write recovery, and error classification.

## Findings

No significant problems remain.

## Verification

- Signed-in, CSRF-protected requests can submit all seven typed actions through the issue action route.
- Every request rechecks current connection access and effective write capability, including confirmed idempotent replays.
- Invalid, stale, removed, non-capable, permission-denied, rate-limited, and reused requests resolve to safe API problems without an unintended write.
- Confirmed rows are patched into the correct open/closed snapshot state, and per-connection ordering prevents a concurrent stale sync from overwriting them.
- Status labels are updated without replacing unrelated labels, including differently-cased GitHub labels, and partial writes remain reconcilable while preserving safe error codes.
- Route, portal-client, repository, provider, schema, replay, permission, synchronization, and error tests cover the piece.

```json
{
  "verdict": "approve",
  "findings": []
}
```
