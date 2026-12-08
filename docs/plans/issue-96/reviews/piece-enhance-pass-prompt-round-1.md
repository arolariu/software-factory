# Review: `enhance-pass-prompt`

The piece is isolated from run persistence and the effect ledger, and its
owner/run/PR authorization, 4,000-character validation, no-tools session and
classified provider failures are covered by focused tests. Two behavior gaps
remain.

1. `parseEnhancedPassPrompt` does not enforce the model-output contract it asks
   the model to follow. Raw JSON and fenced JSON with surrounding prose are
   accepted, so malformed output is not sent through the bounded correction
   path and can bypass strict-response validation.
2. The HTTP route listens only for an incoming request abort. A client that
   cancels after the POST body has been consumed can close the response
   connection without producing that event, leaving the Copilot enhancement
   running until timeout.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/prompt-enhancement.ts",
      "line": 80,
      "summary": "The response parser accepts unfenced JSON and ignores surrounding prose or extra blocks, despite requiring exactly one closed json fence with no prose.",
      "suggestion": "Require the complete trimmed model response to contain exactly one closed ```json block, then parse only its body; route every other shape through invalid-response correction."
    },
    {
      "severity": "medium",
      "path": "src/server/http/routes.ts",
      "line": 393,
      "summary": "Normal client cancellation after the POST body is consumed can close the response connection without emitting IncomingMessage.aborted, so the Copilot request is not cancelled promptly.",
      "suggestion": "Also observe response/socket closure and abort while the response is unfinished, without treating the handler's normal completed response as cancellation; add a route-level cancellation test."
    }
  ]
}
```
