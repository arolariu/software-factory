# Review: issue-action-contract, round 2

## Scope

This round rechecks the action contract, wire-model fields, label and close-reason mappings, duplicate validation, and the compatibility fix for issue rows persisted by older builds.

## Findings

### Newly created issues do not derive their workflow status

The create-issue response always sets `workflowStatus` to `null`, even though the create form accepts arbitrary labels and a submitted `status: todo`, `status: backlog`, or `status: in-review` label is valid. Synced issue rows derive this field from their labels, but the immediate created row remains wrong in the current Issues page state until a later reload or sync.

This violates the row-contract requirement that a current, conflicting, or absent status be represented consistently. The create response should derive `workflowStatus` from the labels accepted by GitHub, including `conflicting` when multiple reserved labels are present.

## Verification

- The round-1 cache compatibility finding is fixed: legacy `repository_rows` issue payloads are hydrated with `workflowStatus: null` and unavailable triage capability, while newer stored values are preserved.
- Action mapping, close-reason mapping, duplicate-reference validation, and conflicting-label derivation remain covered by focused tests.
- The provider remains responsible for writes; this piece still does not render controls or mutate issues through a new action path.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/portal.ts",
      "line": 256,
      "summary": "A newly created issue always reports workflowStatus null even when its submitted labels select or conflict on a reserved workflow status, so the optimistic row disagrees with subsequent synchronized rows.",
      "suggestion": "Derive workflowStatus from the labels returned by GitHub, using workflowStatusFromLabels, instead of hard-coding null in createIssue."
    }
  ]
}
```
