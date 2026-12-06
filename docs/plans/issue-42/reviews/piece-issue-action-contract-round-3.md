# Review: issue-action-contract, round 3

## Scope

This round rechecks the final shared action contract, schema, status derivation, duplicate validation, legacy snapshot compatibility, and create-issue response behavior against the approved piece.

## Findings

No significant problems remain.

## Verification

- The contract exposes all seven grouped actions without putting GitHub REST payload shapes into the UI contract.
- The three reserved status labels are mutually exclusive, and the close mappings produce `completed`, `not_planned`, and `duplicate` exactly.
- Duplicate references reject missing, malformed, zero, negative, unsafe-integer, and self references.
- Issue rows distinguish one selected status, no status, and conflicting reserved labels.
- Legacy persisted issue rows receive safe defaults, and newly created issues derive the same workflow state as synchronized rows.
- Focused tests and the type/Svelte checks pass for the reviewed piece.

```json
{
  "verdict": "approve",
  "findings": []
}
```
