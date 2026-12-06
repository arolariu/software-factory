# Review: hidden dangling-review fix, round 3

The recovery head is now persisted atomically with the outcome. Two issues
still prevent the piece from meeting its requested acceptance checks.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 568,
      "summary": "A normal pass-2 review with unaddressed findings does not trigger the requested hidden mention.",
      "suggestion": "Resolve the conflict between the pass-2 acceptance check and the existing two-fix-round policy with the owner, then align the acceptance check and implementation. The new integration test shows pass 2 has passLimitReached=false and receives an ordinary fix; recovery happens after pass 3 instead."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 614,
      "summary": "Repeated failures of the post-session pull refresh can hold completed recovery indefinitely.",
      "suggestion": "Handle failures of this additional pull read within the bounded recovery path and record a safe outcome or retry only until a persisted deadline. If the initial watchPull succeeds but this second read repeatedly fails or is rate-limited, the exception bypasses the session timeout and terminal outcome; the engine retries without ever advancing the round to merge readiness."
    }
  ]
}
```
