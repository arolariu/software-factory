# Review: Launch review-scoped remediation

The launch uses the existing fix pass and fences feedback, but the findings
below leave the stale-head and actionable-feedback checks unmet.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 284,
      "summary": "The head can change after the guard but before GitHub receives the remediation comment, so stale feedback can still launch against a newer head.",
      "suggestion": "Use a head-bound launch or another provider-supported precondition that prevents stale remediation from landing. Cover a push between the final head read and the actual comment write, including the REST write-spacing delay."
    },
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 262,
      "summary": "A later review-data read failure clears previously observed actionable findings and marks the review approved. If the fix comment was deferred, the piece can become ready without remediation.",
      "suggestion": "Keep the completed actionable snapshot available until launch, or preserve a blocked/recoverable outcome when it cannot be reread. Do not turn known findings into a clean verdict; test a deferred comment followed by a provider read failure."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/instructions.ts",
      "line": 454,
      "summary": "The complete feedback array is serialized into one comment without an aggregate limit. Seventeen permitted 4,000-character findings already exceed GitHub's 65,536-character comment limit, so the fix request is rejected.",
      "suggestion": "Bound the final rendered comment, including escaping, instructions and marker, and handle oversized feedback without silently dropping findings. Test a valid large snapshot at the provider limit."
    }
  ]
}
```
