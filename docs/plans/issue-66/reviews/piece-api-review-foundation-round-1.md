# Review: Add typed GitHub API review access and durable round state

The foundation covers the endpoint, durable round fields, migration, fake port and ledger integration, but two error-handling gaps prevent uncertain review requests and provider states from being represented safely.

1. A transport or timeout failure from the review `POST` is converted to an ordinary skipped result. That lets the effect callback finish successfully, so the effect runner never enters `uncertain` or reconciles the write. A request that reached GitHub can be missed, and a later retry can create a second lifecycle after it completes.
2. Pull-request review `state` accepts any string, and every value other than `PENDING` is treated as completed. An unsupported provider state can therefore appear as a clean completed review instead of a malformed or explicitly skipped result.

The implementation otherwise meets the piece's typed-port, endpoint, migration and test scope without entering the later orchestration piece.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github/github-port.ts",
      "line": 246,
      "summary": "Network failures and timeouts from the review POST are normalized as skipped PROVIDER_ERROR, so the effect is confirmed instead of becoming uncertain and reconciled.",
      "suggestion": "Propagate transport and timeout PROVIDER_ERROR failures to EffectsRunner so it marks the effect uncertain. Keep a skipped PROVIDER_ERROR result only for a definitive provider response such as a handled 503."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github/github-port.ts",
      "line": 68,
      "summary": "The adapter accepts any review state string and treats every state except PENDING as a completed review, which can turn an unknown or exceptional state into a clean result.",
      "suggestion": "Validate the supported GitHub review-state enum, explicitly map terminal and exceptional states, and return MALFORMED or skipped for unsupported values. Add tests for unknown and each supported terminal state."
    }
  ]
}
```
