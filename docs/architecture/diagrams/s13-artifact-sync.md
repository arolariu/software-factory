# S13 · Artifact metadata sync

How does an installation avoid overwriting a newer artifact branch?

```mermaid
sequenceDiagram
  participant Outbox as Metadata outbox
  participant Store as Artifact store
  participant GitHub
  participant DB as Local projection
  Outbox->>Store: Publish coalesced run and work-item updates
  Store->>GitHub: Commit against expected head
  alt Confirmed
    GitHub-->>Store: New commit
    Store->>DB: Advance recorded head
    Store-->>Outbox: Acknowledge batch
  else Head changed
    Store->>GitHub: Read changes and verify provenance and contents
    Store->>Store: Validate metadata records and any committed schemas
    alt Verified fast-forward
      Store->>DB: Apply remote changes
      Store-->>Outbox: Re-evaluate pending local updates
    else Drift
      Store->>DB: Record drift and hold writes
    end
  end
```

The [schema verifier](../../../src/shared/slices/artifacts/branch-metadata.ts)
checks size and UTF-8 on every read. Only an exact match with a previously
verified local schema reuses its validator. Reordered object keys still pass
full verification; array order matters.

An installation must not force-push through drift. Inspect the diff before
acknowledging it. Adopting a higher ownership epoch can make a previously queued
run update obsolete. See [S14](s14-run-takeover.md), the [metadata sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md)
and the [artifact adapter](../../../src/server/slices/artifacts/github/service.ts).
