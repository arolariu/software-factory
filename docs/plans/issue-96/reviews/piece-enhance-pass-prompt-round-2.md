# Review: `enhance-pass-prompt` round 2

The implementation now satisfies the piece scope and acceptance checks. The
response parser requires exactly one complete `json` fence, rejects raw JSON,
surrounding prose and extra blocks, and retries malformed output within the
existing bounded deadline. The route also aborts enhancement when a live
response connection closes, without treating its normal completed response as
cancellation.

The run-scoped endpoint remains owner, CSRF, state and live-PR gated. The
no-tools session fences owner input after fixed rewrite rules, validates a
bounded `{ "prompt": "..." }` response, classifies auth/timeout/network/cancel
and invalid-output failures, and performs no run, session-row, effect, comment,
event or merge write.

```json
{
  "verdict": "approve",
  "findings": []
}
```
