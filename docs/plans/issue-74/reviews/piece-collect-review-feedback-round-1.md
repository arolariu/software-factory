# Review: Collect and normalize actionable Copilot review feedback

The piece has the expected provider boundary, typed feedback, head correlation,
thread filtering, pagination checks, bounded text and focused mocked tests.
Targeted review/ledger tests (138) and `npm run check` pass. The review cannot
approve yet because PR-level feedback is attributed too broadly and without a
bounded review window, while approved review bodies are dropped entirely.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github/github-port.ts",
      "line": 408,
      "summary": "PR-level feedback has no upper time bound: every recognized Copilot comment after submitted_at is treated as belonging to this review, including comments from later remediation or a later review.",
      "suggestion": "Use the fully paged review list to bound comments to this review, for example from its submitted_at to the next Copilot review, and add a stale/later-comment test."
    },
    {
      "severity": "high",
      "path": "src/server/runs/github/github-port.ts",
      "line": 409,
      "summary": "PR comments are matched with the generic isCopilotLogin set instead of the review author or code-reviewer identity, so this can admit cloud-agent comments and can omit comments from the dedicated Copilot pull-request reviewer.",
      "suggestion": "Read the completed review's author, define the reviewer identity for PR comments at the provider boundary, and test both the reviewer login and unrelated Copilot actor logins."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github/github-port.ts",
      "line": 386,
      "summary": "A completed review body is discarded whenever the review state is APPROVED, even when the body contains substantive qualifications or follow-up feedback.",
      "suggestion": "Collect every bounded, non-empty review body and let provider state or later actionable-content normalization determine whether it needs remediation."
    }
  ]
}
```
