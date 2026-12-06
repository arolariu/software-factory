# Review: piece `draft-failures`, round 1

The piece otherwise stays within scope: successful responses retain the existing title/body/labels shape, validation returns no partial draft, categories and retry eligibility are independently testable, and the message mapper covers every category.

The precision requirement is not met for zero-length fields. `rawDraftSchema` enforces `minLength: 1`, and `Value.Check` runs before the dedicated `EMPTY_TITLE`, `EMPTY_BODY`, and `EMPTY_LABEL` checks. A response containing `title: ""`, `body: ""`, or `labels: [""]` therefore reports the generic `INVALID_TYPE` reason instead of the specific empty-field problem. The tests cover whitespace-only values but not zero-length values, so this branch is unverified.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/work-item-draft.ts",
      "line": 158,
      "summary": "Zero-length title, body, and label values fail the minimum-length schema as INVALID_TYPE before the precise EMPTY_* reasons are reached.",
      "suggestion": "Validate trimmed emptiness before Value.Check, or defer minimum-length checks until after type validation, and add parser tests for zero-length title, body, and label values."
    }
  ]
}
```
