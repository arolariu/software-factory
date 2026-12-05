# Review: issue-action-api, round 3

## Scope

This final round rechecks the authenticated endpoint, action mapping, access/capability enforcement, idempotency, revision checks, safe errors, snapshot updates, sync/action ordering, scoped label mutation, and review fixes.

## Findings

No significant problems remain.

## Verification

- All seven actions use one CSRF-protected, authenticated endpoint with strict request and response schemas.
- Current connection access, effective GitHub capability, issue revision, and request-id binding are enforced before a provider result can be accepted.
- Confirmed status and close results patch the correct snapshot state without changing unrelated source freshness.
- Syncs and actions are serialized per connection, so an older sync cannot overwrite a confirmed action.
- Reserved status labels are changed through scoped operations, preserve unrelated labels, compare GitHub names case-insensitively, and reconcile partial writes.
- Partial external failures retain safe provider codes while remaining uncertain and reconcilable.
- Route, portal-client, repository, provider, schema, migration-independent snapshot, rate-limit, permission, and replay tests cover the piece.

```json
{
  "verdict": "approve",
  "findings": []
}
```
