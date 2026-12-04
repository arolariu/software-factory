# Review: github-issue-effects, round 2

## Scope

This round rechecks the repaired capability propagation, durable duplicate recovery, concurrent idempotent receipt behavior, and the forward-only stage migration, together with the original provider, persistence, and mapping acceptance checks.

## Findings

No significant problems remain.

## Verification

- Authoritative GitHub issue reads attach the effective triage capability, while mutations still recheck `issues: write`.
- Status actions preserve ordinary labels, replace all reserved status labels, and remain idempotent by request id.
- Exact close reasons, same-repository issue lookup, marked duplicate comments, stale revisions, safe provider errors, and Azure DevOps unavailability remain covered.
- A confirmed duplicate comment is persisted as a recovery stage, so the next attempt performs only the missing close.
- Concurrent identical request IDs coalesce to one provider operation, and persisted in-flight rows are rejected rather than returned as receipts.
- Migration 15 remains unchanged; migration 16 adds the recovery stage for existing version-15 databases with preserved-row coverage.

```json
{
  "verdict": "approve",
  "findings": []
}
```
