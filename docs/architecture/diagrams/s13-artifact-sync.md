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
    Store->>DB: Read immutable plans, reviews and choices, reserve intended commit
    Store->>Repo: Compare refs and publish checkpoint with new history
    alt Confirmed or reconciled
      Store->>DB: Confirm receipt, tracker head and snapshot version
      Store-->>Outbox: Acknowledge run
    else Unverified
      Store-->>Outbox: Defer update and hold dependent work
    end
  else GitHub
    Outbox->>Store: Retain the native source, each head-changing retry and their reviewers before trimming history
    Store->>Repo: Commit against expected head
    alt Confirmed
      Repo-->>Store: New commit
      Store->>DB: Advance recorded head
      Store-->>Outbox: Acknowledge batch
    else Head changed
      Store->>Repo: Read changes and verify provenance and contents
      Store->>Store: Validate metadata records and any committed schemas
      alt Verified fast-forward
        Store->>DB: Check prior decisions, verdicts and per-piece progress, including no-output retry starts
        alt Consistent
          Store->>DB: Apply remote changes
        else Verified higher run epoch with inconsistent evidence
          Store->>DB: Relinquish ownership and retain local proof for recovery
        end
        Store-->>Outbox: Re-evaluate pending local updates
      else Drift
        Store->>DB: Record drift and hold writes
      end
    end
  end
```

The [local tracker](../../../src/server/slices/repo-connectors/local-git/tracker.ts)
writes full issues and comments directly. The outbox cannot overwrite them with
hosted metadata. Coalescing run updates retains every plan, decision and verdict.

The [bounded projection](../data-model.md#artifact-branch) preserves scope
and decision evidence before trimming old display rows. Recovery checks
the full Classic Git history, not just the displayed reviews.

The [schema verifier](../../../src/shared/slices/artifacts/branch-metadata.ts)
checks size and UTF-8 on every read. Only an exact match with a previously
verified local schema reuses its validator. Reordered object keys still pass
full verification; array order matters. The original v1 run schema also
remains readable.

An installation must not force-push through drift. Inspect the diff before
acknowledging it. Adopting a higher ownership epoch can make a previously queued
run update obsolete. See [S14](s14-run-takeover.md), the [metadata sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md)
and the [artifact adapter](../../../src/server/slices/artifacts/github/service.ts).
