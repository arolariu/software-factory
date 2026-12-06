# Review: Launch review-scoped remediation

The reread-failure and comment-size handling now block safely, but the
stale-head guarantee and large inline-feedback launch remain unresolved.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 297,
      "summary": "A push after the head check but before the comment reaches GitHub can still launch stale feedback against a newer head.",
      "suggestion": "Use a provider-enforced head precondition or revise the launch design so a stale request cannot land. Cover a push between the head read and the actual comment write, including the REST write-spacing delay."
    },
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 415,
      "summary": "Persisting all inline findings can exceed the 40,000-character verdict_json database constraint, aborting the tick before remediation starts for otherwise valid feedback.",
      "suggestion": "Keep the stored verdict within its database limit without losing the feedback used for the fix request, and test multiple large inline findings whose rendered comment still fits."
    }
  ]
}
```
