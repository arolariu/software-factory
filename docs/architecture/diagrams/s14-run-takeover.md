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
  opt Classic Git
    B->>B: Verify history digests, decisions, reviews, effects and Git ancestry
    B-->>Owner: Show unsigned checkpoint, target and run tips
    Owner->>B: Confirm previous factory stopped and choose recovery or retirement
  end
  B-->>Owner: Present state and provenance
  Owner->>B: Confirm with request ID and expected epoch
  B->>GH: Re-read run
  opt Hosted resume with accepted risk
    B->>B: Verify each accepted verdict at its publication commit
  end
  alt Stale, incomplete or terminal
    B-->>Owner: Refuse takeover and refresh
  else Eligible
    B->>GH: Conditional commit with next ownership epoch
    GH-->>B: Confirmed head
    B->>B: Bind local access, preserve original holds and mark in-flight writes uncertain
    alt Classic Git
      B-->>Owner: Pause for next action or record stopped attempt
    else Shared hosted branch
      A->>GH: Check ownership before further writes
      GH-->>A: New owner and epoch
      A->>A: Step down to mirrored state
    end
    opt Unpublished scope hold without a private clone
      Owner->>B: Recheck the transferred hold
      B->>B: Verify original session and checkout head before rebuilding on the next tick
    end
    opt Resuming with an earlier piece decision
      B->>B: Derive the effect subject from the claim and reconcile it
      alt Confirmed remote fix
        B->>B: Observe its existing session without sending another request
      else No outstanding write
        B->>B: Check the live branch, verdict, native feedback and checks
        B-->>Owner: Ask again if blockers remain
      end
    end
  end
```

The two installations belong to one owner. A conditional write can itself race or
return an unknown result. The [command handler](../../../src/server/slices/runs/commands/commands.ts)
keeps takeover intent for reconciliation rather than treating a timeout as success.
For [Classic Git](../../operations.md#move-or-recover-a-classic-git-repository), the
claim also checks the tracker head, checkpoint blob, target and run refs. Copies
do not coordinate. An ownership change does not stop a separate installation.
See the [sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md).
