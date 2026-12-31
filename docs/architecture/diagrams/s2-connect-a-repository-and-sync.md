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
    Owner->>Portal: Enter the repository URL
    Portal->>Factory: Start a device flow for that repository
    Owner->>Repo: Approve the device code on GitHub.com
    Factory->>Repo: Verify identity and access
    Portal->>Factory: Complete the approved flow
    Factory->>Factory: Record the grant and connection
    Factory->>Repo: Fetch default history and optional information ref in background
  end
  Factory->>Queue: Schedule Sync
  opt Writable GitHub.com repository
    Factory->>Repo: Inspect or initialize the owner artifact branch in the background
  end
  loop Per source
    Queue->>Repo: Read issues or pull requests
    alt Read succeeds
      Queue->>Factory: Publish snapshot and freshness
    else Incomplete or refused
      Queue->>Factory: Record source problem
    end
  end
  Portal->>Factory: Read a source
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
  opt Owner reviews a standalone pull request
    Portal->>Factory: Read live record and changed files
    Factory->>Repo: Check identity, target and same-repository source
    Factory-->>Portal: Diff, revision and both commits
    opt Owner confirms merge
      Portal->>Factory: Send reviewed commits, revision and request ID
      alt Classic Git
        Factory->>Repo: Verify source and move unoccupied target and tracker atomically
      else GitHub
        Factory->>Repo: Recheck tips, reserve receipt and merge with expected head
      end
    end
  end
  opt Owner chooses Disconnect in Repositories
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

The portal reads up to four repository snapshot chains per tab, including Load more.
An unavailable source can trigger a bounded recovery through the existing queue.
That is not a synchronous provider fetch inside the read. Manual and automatic
Sync share the same connection-generation guard. Creating the artifact branch or
tracker is a separate write; a manual Sync also does it while the connection has no
record of the branch. For [Classic Git](../../operations.md#classic-git), Sync also
checks ready runs and can record a verified manual merge. It never merges a target.

[Sync implementation](../../../src/server/slices/repositories/sync.ts) ·
[Artifact branch](../data-model.md#artifact-branch) · [Issue decisions](../../adr/issue-decisions.md#repositories-and-work-items)
