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
  Engine->>Workspace: Validate and commit
  Engine->>Repo: Publish branch and create draft PR
  Engine-->>Owner: Present plan
  Owner->>Engine: Approve revision
  loop Pieces in dependency order
    Engine->>SDK: Implement, test and gather requested evidence
    SDK->>Workspace: Edit files and run commands
    Engine->>Workspace: Verify changes and commit
    Engine->>Repo: Publish changes and evidence if present
    Engine->>SDK: Review or address findings
    Engine->>Workspace: Validate review and changes
    Engine->>Repo: Publish review document and check results
  end
  Engine->>Workspace: Test merge against base
  opt Resolution required
    Engine->>Workspace: Prepare merge at the bound heads
    break No matching active merge
      Engine-->>Owner: Check the branch and recheck without spending a resolver turn
    end
    Engine->>SDK: Resolve the prepared merge without publishing
    Engine->>Workspace: Verify resolution and commit
    Engine->>Repo: Publish resolution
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
