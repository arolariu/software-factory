# Review: issue-edit-backend, round 3

The round-two fixes preserve unsupported Azure fields, reject empty normalized
patches, and make a confirmed update replayable if the connection generation
changes during the write. One authorization race remains between the live edit
metadata read and the external update.

The service resolves the provider and connection before awaiting
`editWorkItem`. It does not re-check that the same connection generation and
grant are still current after that metadata read and validation. If a reconnect,
removal, or access denial lands during the await, the stale client can still
reserve the effect and perform the update. The new confirmed-result bypass then
legitimately suppresses the post-write generation failure, but this covers a
generation change that occurred before the write began as well as one that
occurred after the host call started.

Re-check `current(found, requester)` (and the grant state it embodies)
immediately after edit metadata and canonical patch validation, before reserving
or beginning the effect. Keep the confirmed-result bypass only for races that
occur after the external write has begun. Add a test that changes the connection
generation or denies access inside `editWorkItem` and proves `updateWorkItem`
is never called.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/sync.ts",
      "line": 404,
      "summary": "The update does not revalidate connection generation and grant state after the awaited edit-metadata read, so a reconnect or denial during that read can still lead to a write with stale credentials.",
      "suggestion": "Re-check current(found, requester) immediately after metadata normalization and before reserving or beginning the update; retain confirmed bypass only for changes after the write starts, and test a generation change during editWorkItem."
    }
  ]
}
```
