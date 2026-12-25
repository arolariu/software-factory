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
  break Runtime differs from the local mirror or a session
    B-->>Owner: Refuse takeover without changing ownership
  end
  opt Classic Git
    B->>B: Verify history, plan, reviews, effects and Git ancestry
    B-->>Owner: Show unsigned checkpoint, target and run tips
    Owner->>B: Confirm previous factory stopped and choose recovery or retirement
  end
  B-->>Owner: Present state and provenance
  Owner->>B: Confirm with request ID, epoch and reviewed blob
  B->>GH: Re-read run
  alt Stale, terminal or conflicting runtime
    B-->>Owner: Refuse takeover and refresh
  else Eligible
    B->>B: Persist takeover intent
    B->>GH: Conditional commit with next ownership epoch
    GH-->>B: Confirmed head
    B->>B: Bind local access and reconcile work
    alt Classic Git
      B-->>Owner: Pause for next action or record stopped attempt
    else Shared hosted branch
      A->>GH: Check ownership before further writes
      GH-->>A: New owner and epoch
      alt Verified claim for the same runtime
        A->>A: Step down to mirrored state and cancel queued snapshots
      else Untrusted or conflicting claim
        A->>A: Keep local history and hold writes pending verified repair
      end
    end
  end
```

The two installations belong to one owner. A conditional write can itself race or
return an unknown result. The [command handler](../../../src/server/slices/runs/commands/merge-and-takeover.ts)
keeps takeover intent for reconciliation rather than treating a timeout as success.
See [sync and ownership](../data-model.md#sync-and-ownership).
For [Classic Git](../../operations.md#move-or-recover-a-classic-git-repository), the
claim also checks the tracker head, checkpoint blob, target and run refs. Copies
do not coordinate. An ownership change does not stop a separate installation.
On GitHub, the previous installation still writes if the branch or provider is
unavailable during its ownership check; recorded drift or an unverified change stops it.
See the [archived sync design](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-10-branch-metadata-sync-design.md).
