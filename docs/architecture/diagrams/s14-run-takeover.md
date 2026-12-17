# S14 · Run takeover

How does one installation take over a mirrored run without sharing a database?

```mermaid
sequenceDiagram
  actor Owner
  participant B as Mirroring installation
  participant GH as Artifact branch
  participant A as Previous installation
  Owner->>B: Preview takeover
  B->>GH: Inspect current run and ownership
  B-->>Owner: Present state and provenance
  Owner->>B: Confirm with request ID, epoch and reviewed blob for resume
  B->>GH: Re-read run
  alt Stale or terminal
    B-->>Owner: Refuse takeover and refresh
  else Eligible
    B->>B: Persist takeover intent
    B->>GH: Conditional commit with next ownership epoch
    GH-->>B: Confirmed head
    B->>B: Bind local access and reconcile work
    A->>GH: Check ownership before further writes
    GH-->>A: New owner and epoch
    A->>A: Step down to mirrored state
  end
```

The two installations belong to one owner. A conditional write can itself race or
return an unknown result. The [command handler](../../../src/server/slices/runs/commands/merge-and-takeover.ts)
keeps takeover intent for reconciliation rather than treating a timeout as success.
See [sync and ownership](../data-model.md#sync-and-ownership).
