# S6 · Factory-managed run

Which actions belong to local SDK turns and which writes belong to the factory?

```mermaid
sequenceDiagram
  actor Owner
  participant Engine
  participant Workspace as Local Git workspace
  participant SDK as Copilot SDK supervisor
  participant GitHub
  Owner->>Engine: Start factory-managed run
  Engine->>Workspace: Prepare branch and checkout
  Engine->>SDK: Start planner with bundled planner package
  SDK->>Workspace: Write plan and ADR
  Engine->>Workspace: Validate and commit
  Engine->>GitHub: Push and create draft PR
  Engine-->>Owner: Present plan
  Owner->>Engine: Approve revision
  loop Pieces in dependency order
    Engine->>SDK: Implement, test and gather requested evidence
    SDK->>Workspace: Edit files and run commands
    Engine->>Workspace: Verify changes and commit
    Engine->>GitHub: Push changes and publish evidence if present
    Engine->>SDK: Review or address findings
    Engine->>Workspace: Validate review and changes
    Engine->>GitHub: Push and check results
  end
  Engine->>Workspace: Test merge against base
  opt Resolution required
    Engine->>SDK: Run resolver turn
    Engine->>Workspace: Verify resolution and commit
    Engine->>GitHub: Push resolution
  end
  Engine-->>Owner: Ready for review or action required
```

The supervisor permits one active turn per run. The instance defaults to two slots
and can be configured for one to eight. Local shell commands run as the factory OS
user; the workspace is **not** a sandbox. The resolver cannot authorize the final
merge. The [runtime matrix](../runtime-capability-matrix.md) covers limits and recovery.

[Local phases](../../../src/server/slices/runs/runtimes/factory-managed/) · [Bundled packages](../../../agents/) ·
[ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md) · [Stop and restart](s11-stop-and-recovery.md)
