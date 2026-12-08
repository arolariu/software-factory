# Review: track remediation outcome

The normal outcome paths have focused coverage, but recovery and stop cases
still leave some remediation outcomes unreported or misclassified.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 106,
      "summary": "A previously posted native-review fix using the supported legacy mention:fix:<piece>:<round> subject is not recognized as remediation. Its failure is routed to Retry piece rather than Retry review, and its success does not conclude the round or record remediation success.",
      "suggestion": "Recognize the legacy subject for a native-review round when following the session, and extend the legacy replay test through success and failure."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 239,
      "summary": "After a confirmed or reconciled fix comment but before the round is moved to followed_up, a stop retires the reserved session without recording a remediation outcome or detach because the round is still posted.",
      "suggestion": "Handle confirmed or uncertain review-scoped effects and their posted rounds during stop, recording a clean detach or tracking the associated task without launching replacement work. Cover a restart and stop at this boundary."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 110,
      "summary": "If provider access is lost while stopping a tracked remediation, endStopping deactivates the session but leaves its round and activity reporting only that remediation started.",
      "suggestion": "Record an explicit detached outcome for active remediation sessions when access loss prevents further observation, without claiming the provider task was cancelled."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 251,
      "summary": "A terminal task cannot be retired if the subsequent pull or comparison read repeatedly fails: the stop phase retries indefinitely even though the task has already ended, and its final model and usage are not saved.",
      "suggestion": "Persist the terminal task observation independently of pull comparison and provide a bounded or clean-detach outcome when the completion head cannot be determined. Test provider errors during stop."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 455,
      "summary": "When the review-round limit is exhausted with actionable feedback, no remediation is launched, but the round is concluded without a skipped remediation activity or explicit skip reason.",
      "suggestion": "Record a safe, distinguishable skipped outcome for the exhausted-budget path while preserving the open finding count, and assert it in the existing limit test."
    }
  ]
}
```
