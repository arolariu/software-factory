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
    opt Selection expired
      Portal-->>Owner: Register or select again and reinspect refs before confirmation
    end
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
  Note over Portal: Disable Load more while refreshing cached rows
  Factory-->>Portal: Source state and available results
  opt Owner chooses Retry failed syncs
    Portal->>Portal: Select confirmed failures, including partial syncs
    Portal->>Portal: Match checked idle connections by connection and repository IDs
    Portal->>Factory: Request Sync only for those bindings
  end
  opt Owner chooses Check remaining repositories
    Portal->>Portal: Snapshot distinct unchecked connections not already being checked
    loop One connection at a time while signed in
      Portal->>Portal: Capture current binding and access revisions
      Portal->>Portal: Recheck the live binding and eligibility after CSRF
      opt Still eligible
        Portal->>Factory: Check access for this connection
        Factory-->>Portal: Current connections or error
        Portal->>Portal: Collapse duplicate rows and honor revocations
        Portal->>Portal: Compare revisions to preserve intervening changes per binding
        Portal-->>Owner: Show progress, confirmed access and remaining fixes
      end
    end
  end
  opt Owner chooses Disconnect in Settings
    Portal-->>Owner: Name the repository and warn about access and unsaved drafts
    opt Owner confirms
      Portal->>Factory: Recheck owner and connections
      alt Reviewed binding still current
        Portal->>Factory: Revoke authorization for that connection
        Portal->>Portal: Retire its drafts and refresh Settings
      else Binding changed or unverified
        Portal-->>Owner: Stop and request a fresh review
      end
    end
  end
```

Keeping the connection sends no revoke. Access lost independently of the
owner's choice does not wait for this dialog.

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
