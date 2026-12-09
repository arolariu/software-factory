# Review: issue-edit-backend, round 2

The canonical no-op finding from round 1 is fixed: provider normalization now
occurs before sparse validation, and direct provider writes use the same
idempotent canonical values. Two remaining acceptance problems affect
unsupported-field rejection and confirmed replay.

- **Medium — `src/server/repositories/azure-devops.ts:21`.** Azure DevOps
  normalization drops `labels` and `assignees`. Because the service validates
  the normalized object, a request containing only one of those fields becomes
  an empty patch instead of being rejected as unsupported. It can reserve an
  effect and send a test-only JSON patch that appears successful.
- **Medium — `src/server/repositories/sync.ts:264`.** The generic `live`
  wrapper checks the connection generation after its callback. An issue update
  confirms the durable effect inside that callback, so a concurrent reconnect
  or removal can make the request fail after the host write succeeded. A replay
  under the new generation also changes the request fingerprint and is rejected
  as a reused request id, so the confirmed result cannot be recovered reliably.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/azure-devops.ts",
      "line": 21,
      "summary": "Azure DevOps normalization discards labels and assignees, turning unsupported-only requests into empty updates that can reserve an effect and perform a test-only patch.",
      "suggestion": "Preserve unsupported keys during normalization so sparse validation rejects FIELD_UNAVAILABLE, and defensively reject an empty canonical patch before reserving an effect."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/sync.ts",
      "line": 264,
      "summary": "A post-write generation check can report ACCESS_UNVERIFIED after the effect is confirmed, while the next generation changes the replay fingerprint and makes the confirmed request unrecoverable.",
      "suggestion": "Complete the access and generation guard before an update write and skip or safely bypass the post-callback check once the durable effect has been confirmed, while permitting replay of that confirmed logical request."
    }
  ]
}
```
