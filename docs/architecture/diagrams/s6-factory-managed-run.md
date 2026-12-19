# S6 · Factory-managed run

Which actions belong to local SDK turns and which writes belong to the factory?

```mermaid
sequenceDiagram
  actor Owner
  participant Engine
  participant Workspace as Local Git workspace
  participant SDK as Copilot SDK supervisor
  participant Repo as Hosted or Classic Git repository
  Owner->>Engine: Start factory-managed run
  Engine->>Workspace: Prepare private branch and checkout
  Engine->>SDK: Send checked Markdown with the generated planner package
  SDK->>Workspace: Write plan and ADR
  Engine->>Workspace: Check paths before commit, then verify the proposal and documents at the commit
  Engine->>Repo: Publish branch, create draft PR and verify the observed head
  Engine-->>Owner: Present plan
  Owner->>Engine: Approve revision
  loop Pieces in dependency order
    Engine->>SDK: Assign piece, evidence and scope check at prepared head
    SDK->>Workspace: Edit files and run commands
    Engine->>Workspace: Protect the plan and reviews before commit and recheck the committed diff
    Engine->>Repo: Publish changes and evidence if present
    Engine->>SDK: Review the code head or fix verified findings
    Engine->>Workspace: Validate only the assigned review file and its verdict for the code head
    Note over Engine,Workspace: Reset only unpublished work in the private clone on a scope violation
    Engine->>Repo: Publish review document and observe complete checks on the published head
    Note over Engine,Repo: Evidence refresh verifies the review-only diff and the published verdict
    Note over Engine,Repo: Classic Git has no hosted checks
  end
  Engine->>Repo: Verify the final PR target and reviewed head
  Engine->>Workspace: Test merge against base
  opt Resolution required
    Engine->>Workspace: Prepare merge at the bound heads
    break Missing or inconsistent MERGE_HEAD
      Engine-->>Owner: Hold without starting a resolver turn
    end
    Engine->>SDK: Supply approved intent, bound commits and actual conflicts
    break Incompatible intentions
      SDK->>Engine: ask_requester explains consequences and ends the attempt
      Engine-->>Owner: Ask for a choice without publishing
    end
    Engine->>Workspace: Compare edits with the untouched merge tree and check conflicted paths
    Engine->>Workspace: Commit and recheck parents, scope and markers
    Engine->>Repo: Publish resolution
    Engine->>Repo: Validate the resulting PR head and checks
  end
  opt Successful Classic Git review
    Engine->>Repo: Pin final reviewed head and base
  end
  Engine-->>Owner: Ready for review or action required
  opt Classic Git ready for review
    alt Owner confirms portal merge
      Engine->>Repo: Guard checkouts and compare refs before updating target and tracker
    else Owner merges in Git
      Engine->>Repo: Verify reviewed head is an ancestor of the target
    end
  end
```

The supervisor permits one active turn per run. The instance defaults to two slots
and can be configured for one to eight. Local shell commands run as the factory OS
user; the workspace is **not** a sandbox. The resolver cannot authorize the final
merge. The [runtime matrix](../runtime-capability-matrix.md) covers limits and recovery.

[Local phases](../../../src/server/slices/runs/runtimes/factory-managed/) · [Bundled packages](../../../agents/) ·
[ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md) · [Stop and restart](s11-stop-and-recovery.md)
