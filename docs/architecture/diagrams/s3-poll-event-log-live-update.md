# S3 · Run activity and live updates

How does an observation reach the Activity tab, including after a disconnect?

```mermaid
sequenceDiagram
  participant Source as GitHub poll or local SDK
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
  opt Surrounding events open
    Portal->>Portal: Keep the inspected sequence while it stays loaded and the query is unchanged
  end
  opt Freeze view
    Portal->>Portal: Hold the loaded window and count matching arrivals
    Portal->>Factory: Read a fresh tail on resume
  end
  opt Connection interrupted
    Portal->>Factory: Resume from last sequence
    Factory->>Store: Read retained events after cursor
    Factory-->>Portal: Catch up and follow
  end
```

The sequence is ordered but not gapless per run. This is not the proposed global
stream in [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md).
[Telemetry](t2-telemetry-flow.md) is separate.

[Activity client](../../../src/web/slices/runs/activity-client.ts) · [Run routes](../../../src/server/core/composition/portal-routes.ts) ·
[Activity design](../../superpowers/specs/2026-12-13-unified-run-activity-design.md)
