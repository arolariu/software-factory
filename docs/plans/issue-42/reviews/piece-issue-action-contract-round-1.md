# Review: issue-action-contract, round 1

## Scope

The piece adds the seven-action contract, status-label and close-reason mappings, duplicate-reference validation, and the issue-row workflow status and triage-capability fields. It does not add a provider mutation or render the controls.

## Findings

### Cached issue rows are incompatible with the new required DTO fields

`workflowStatus` and `triage` are required by the updated issue-row schema, but persisted issue payloads are parsed and returned from `repository_rows` without normalizing older JSON. An existing installation can therefore retain a valid snapshot created before this piece and receive an internal error when that snapshot is validated through the issues route. This lasts until a successful sync replaces every cached work-item row.

The contract piece should either invalidate old work-item snapshots as part of its data transition or hydrate legacy rows with safe defaults before validating the response. Existing cached state should not make the issue list fail after an upgrade.

## Verification

- The shared action mapping covers the three active labels and the exact `completed`, `not_planned`, and `duplicate` close reasons.
- The duplicate parser covers empty, malformed, zero, negative, unsafe-integer, and self references.
- Unit and adapter tests distinguish a single status, no status, and conflicting status labels.
- This review did not find a problem with the provider-neutral action identifiers or the no-provider-call scope boundary.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/shared/api/schemas.ts",
      "line": 56,
      "summary": "Required workflowStatus and triage fields invalidate issue rows already persisted by older builds, so the issues response can fail validation until a new sync replaces the cache.",
      "suggestion": "Invalidate legacy work-item snapshots during upgrade or hydrate parsed repository_rows payloads with workflowStatus null and an unavailable triage capability before response validation."
    }
  ]
}
```
