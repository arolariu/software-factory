# Review: Launch review-scoped remediation

The verdict storage fix preserves the feedback used for the fix request, but
the stale-head guarantee remains unmet.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 314,
      "summary": "A push after the head check but before the comment reaches GitHub can still launch stale feedback against a newer head.",
      "suggestion": "Use a provider-enforced head precondition or revise the launch design so a stale request cannot land. Cover a push between the head read and the actual comment write, including the REST write-spacing delay."
    }
  ]
}
```
