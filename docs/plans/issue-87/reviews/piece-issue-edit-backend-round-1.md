# Review: issue-edit-backend, round 1

The piece establishes the normalized edit descriptor, constrained choices,
CSRF-protected sparse update route, provider-owned writes, revision checks,
durable request-id handling, snapshot refresh, and focused tests. The remaining
problem is that no-op detection happens on raw input while both providers later
canonicalize text. A patch that differs only through neutralization is accepted
and still reserves and performs an external write even though the resulting
host value is unchanged.

## Finding

- **Medium — `src/server/repositories/sync.ts:76`.** `validateIssueChanges`
  compares title and description text before provider normalization. GitHub
  neutralizes mentions and HTML-comment openings, and Azure DevOps also escapes
  description HTML. For example, an edit from `Report @​alice` to
  `Report @alice` passes this validation but becomes the same stored GitHub
  title. This violates the acceptance requirement that the update request
  contain only changed fields and can perform an unnecessary host write.

Canonicalize each text field with the selected provider before the no-op
comparison, or expose a provider method that normalizes and validates the
candidate patch before reserving the effect. Add provider/service tests proving
that neutralization-equivalent title or description values are rejected before
the update method is called.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/sync.ts",
      "line": 76,
      "summary": "No-op validation compares raw text while providers later neutralize or escape it, so a canonical no-op can reserve and perform an unnecessary host write.",
      "suggestion": "Canonicalize candidate title and description values through the provider before sparse no-op comparison, and test that equivalent neutralized values fail before the provider update."
    }
  ]
}
```
