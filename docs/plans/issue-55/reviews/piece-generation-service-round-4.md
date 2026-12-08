# Generation service piece review, round 4

The route, validation, no-persistence boundary, cancellation, cleanup, and provider-error normalization continue to meet the approved piece. The turn-correlation finding from round 3 remains unresolved: completion and error events are still matched through the optional `interactionId` telemetry field rather than the initiating SDK message ID.

As a result, a successful turn can time out when the runtime omits or reuses `interactionId`, and a session-wide error can be attributed to this request without proving that it belongs to the submitted message.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/capabilities/skill-generation.ts",
      "line": 49,
      "summary": "Turn correlation still depends on optional interactionId, so valid assistant events may be ignored and session.error events are not proven to belong to the submitted message.",
      "suggestion": "Correlate with the messageId returned by send(), user.message.data.messageId, and completion/error originatingMessageId; buffer events received before send resolves and add coverage for omitted or reused interactionId."
    }
  ]
}
```
