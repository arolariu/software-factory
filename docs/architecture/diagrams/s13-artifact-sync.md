# S13 · Artifact metadata sync

How does an installation avoid overwriting a newer artifact branch?

```mermaid
sequenceDiagram
  participant Outbox as Metadata outbox
  participant Store as Artifact store
  participant Repo as Artifact branch
  participant DB as Local projection
  alt Classic Git
    Outbox->>Store: Flush latest checkpoint for an owned run
    Store->>DB: Read immutable history, reserve intended commit
    Store->>Repo: Compare refs and publish checkpoint with new history
    alt Confirmed or reconciled
      Store->>DB: Confirm receipt, tracker head and snapshot version
      Store-->>Outbox: Acknowledge run
    else Unverified
      Store-->>Outbox: Defer update and hold dependent work
    end
  else GitHub
    Outbox->>Store: Publish coalesced run and work-item updates
    Store->>Repo: Commit against expected head
    alt Confirmed
      Repo-->>Store: New commit
      Store->>DB: Advance recorded head
      Store-->>Outbox: Acknowledge batch
    else Head changed
      Store->>Repo: Read changes and verify provenance and contents
      Store->>Store: Validate metadata records and any committed schemas
      alt Verified fast-forward
        Store->>Repo: Read changed blobs (four at once per hydration, batches of 16 by default)
        Store->>DB: Apply remote changes
        Store-->>Outbox: Re-evaluate pending local updates
      else Drift
        Store->>DB: Record drift and hold writes
        Note over Store,Repo: Review changed job files against the observed head
      end
    end
  end
```

The [local tracker](../../../src/server/slices/repo-connectors/local-git/tracker.ts)
writes full issues and comments directly. The outbox cannot overwrite them with
hosted metadata. Coalescing run updates retains every plan, decision and verdict.

The [schema verifier](../../../src/shared/slices/artifacts/branch-metadata.ts)
checks size and UTF-8 on every read. Only an exact match with a previously
verified local schema reuses its validator. Reordered object keys still pass
full verification; array order matters.

Each [hydration](../../../src/server/slices/artifacts/metadata-sync/hydrator.ts)
records successful reads even if another read fails. A transient failure leaves
the head pending so the next poll can retry missing records. The separate
[image validation](../../../src/server/slices/artifacts/attachments/image-validation.ts)
limit is two decodes across the server process.

An installation must not force-push through drift. Load every changed file in
Jobs before acknowledging drift. If a diff is unavailable, the artifact adapter
links to the verified repository at the exact base and head, or the head's
`jobs/` tree when there is no base. Confirming external review never overrides
missing pages or invalid YAML. Adopting a higher ownership epoch can make a previously queued
run update obsolete. See [S14](s14-run-takeover.md), the [metadata sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md)
and the [artifact adapter](../../../src/server/slices/artifacts/github/service.ts).
