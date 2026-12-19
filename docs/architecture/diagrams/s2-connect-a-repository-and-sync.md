# S2 · Connect a repository and Sync

What does connecting a GitHub.com or Classic Git repository read, and where can it write?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  participant Queue as Sync queue
  participant Repo as Repository
  alt Classic Git
    Owner->>Factory: Register exact root on host or select via desktop
    Portal->>Factory: Inspect expiring selection ID and target
    Factory->>Repo: Verify root and committed refs
    Factory-->>Portal: Label, branches and tips
    Owner->>Portal: Confirm creation or adoption
    Portal->>Factory: Send request ID and reviewed tips
    Factory->>Repo: Create orphan tracker or validate existing records
    Factory->>Factory: Bind UUID and directory, import runs as mirrors
  else GitHub.com
    Owner->>Portal: Connect repository
    Portal->>Factory: Select repository under grant
    Factory->>Repo: Verify identity and access
    Factory->>Factory: Record connection
    opt Artifact storage available
      Factory->>Repo: Inspect or initialize owner artifact branch
    end
  end
  Factory->>Queue: Schedule Sync
  loop Per source
    Queue->>Repo: Read issues or pull requests
    alt Read succeeds
      Queue->>Factory: Publish snapshot and freshness
    else Incomplete or refused
      Queue->>Factory: Record source problem
    end
  end
  Portal->>Portal: Cancel superseded reads for this view only
  Portal->>Factory: Read snapshot pages (up to four repositories per tab)
  Factory-->>Portal: Source state and available results
```

An unavailable source can trigger a bounded recovery through the existing queue.
That is not a synchronous provider fetch inside the read. Manual and automatic
Sync share the same connection-generation guard. Tracker initialization is a
separate write. For [Classic Git](../../operations.md#classic-git), Sync also
checks ready runs and can record a verified manual merge. It never merges a target.

Issues and Pull requests [share four reads](../../../src/web/slices/workbench/scope-sync.ts)
per browser tab, including **Load more**. One repository holds a slot for its
sequential pages. A scope change, state switch or refresh aborts that view's
previous requests and skips its queued reads before they start. Other views
and the server's Sync queue keep running.

[Sync implementation](../../../src/server/slices/repositories/sync.ts) ·
[Artifact branch](../data-model.md#artifact-branch) · [Issue decisions](../../adr/issue-decisions.md#repositories-and-work-items)
