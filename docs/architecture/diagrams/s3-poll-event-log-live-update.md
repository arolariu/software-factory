# S3 · Run activity and live updates

How does an observation reach the Activity tab, including after a disconnect?

```mermaid
sequenceDiagram
  participant Source as Engine, GitHub poll, local SDK or runner
  participant Factory
  participant Store as SQLite
  participant Portal as Static portal
  loop Online with connections, every 30 seconds including hidden tabs
    Portal->>Factory: GET /api/run-pulse
    Factory->>Store: Visible active runs and weekly usage candidates
    alt Access still current
      Factory-->>Portal: Checked bindings, active stages, pending IDs, first request and credits
      opt Returning from a hidden tab
        Portal->>Portal: Compare only runs observed under the same binding
      end
    else Checked access lost
      Portal->>Portal: Retire pending pulse and clear obsolete links and credits
    end
  end
  opt A report view needs history
    Portal->>Factory: GET /api/runs with the selected range
    Factory-->>Portal: Full report for the page
  end
  Note over Portal,Factory: The Activity tab owns a separate per-run stream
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

The sequence is ordered but not gapless per run. The [SDK catalog](../../../src/server/slices/runs/activity/sdk-catalog.ts)
classifies event types; it is not a guarantee that every event reaches a browser.
For example, the [runner](../../../src-byoc/runner/src/session_manager.rs) drops
`_delta` events and bounds payloads before forwarding them to the
[BYOC bridge](../../../src/server/slices/runs/byoc-bridge.ts).
The [run pulse](../../../src/server/slices/runs/pulse.ts) is global, not scoped to the
current repository. Its weekly usage includes qualifying finished runs. It is
independent of report refreshes and does not open an event stream.
This is not the proposed global
stream in [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md).
[Telemetry](t2-telemetry-flow.md) is separate.

[Activity client](../../../src/web/slices/runs/activity-client.ts) · [Run routes](../../../src/server/slices/runs/routes.ts) ·
[SSE handler](../../../src/server/slices/runs/activity-stream-route.ts)
