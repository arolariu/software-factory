# Generation service piece review, round 3

The route, validation, no-persistence boundary, cleanup, and user-facing error handling are aligned with the approved piece. One turn-correlation gap remains: the implementation treats the optional `interactionId` telemetry field as the identity of the submitted turn, while the pinned SDK's reliable correlation value is the message ID returned by `send()` and the `originatingMessageId` carried by completion events.

This can make a valid response time out when the runtime omits or reuses `interactionId`, even though the model completed successfully.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/capabilities/skill-generation.ts",
      "line": 48,
      "summary": "finalReply correlates the turn through the optional telemetry interactionId, so valid assistant events can be ignored when the runtime omits or reuses that value; terminal errors are not correlated to the initiating message either.",
      "suggestion": "Use the messageId returned by session.send() together with user.message.data.messageId and assistant/error originatingMessageId. Buffer events that arrive before send resolves, and keep only a narrowly documented compatibility fallback for runtimes that lack originating IDs."
    }
  ]
}
```
