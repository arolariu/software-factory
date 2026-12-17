# S3 · Run activity and live updates

How does an observation reach the Activity tab, including after a disconnect?

```mermaid
sequenceDiagram
  participant Source as Engine, GitHub poll, local SDK or runner
  participant Factory
  participant Store as SQLite
  participant Portal
  Portal->>Factory: GET /api/runs/:id/activity
  Factory->>Store: Read authorized page
  Factory-->>Portal: Snapshot with sequence values
  Portal->>Factory: GET /api/runs/:id/activity/stream
  Source->>Factory: New observation
  Factory->>Store: Persist normalized activity
  Store-->>Factory: Commit
  Factory-->>Portal: Server-sent activity
  opt Connection interrupted
    Portal->>Factory: Resume from last sequence
    Factory->>Store: Read retained events after cursor
    Factory-->>Portal: Catch up and follow
  end
```

The sequence is ordered but not gapless per run. The [SDK catalog](../../../src/server/slices/runs/activity/sdk-catalog.ts)
classifies event types; it is not a guarantee that every event reaches a browser.
For example, the [runner](../../../src-byoc/runner/src/session_manager.rs) drops
`_delta` events and bounds payloads before forwarding them to the
[BYOC bridge](../../../src/server/slices/runs/byoc-bridge.ts). This is not the proposed global
stream in [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md).
[Telemetry](t2-telemetry-flow.md) is separate.

[Activity client](../../../src/web/slices/runs/activity-client.ts) · [Run routes](../../../src/server/slices/runs/routes.ts) ·
[SSE handler](../../../src/server/slices/runs/activity-stream-route.ts)
