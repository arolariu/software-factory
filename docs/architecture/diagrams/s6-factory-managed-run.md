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
  alt Same request pending or already accepted
    Engine->>Engine: Wait for the first admission or read its receipt
  else New start
    Engine->>Workspace: Check host Git without using a cached result
    Engine->>Repo: Verify issue and write access
    Engine->>Engine: Recheck the connection, grant and Team runs policy
    break Prerequisite failed
      Engine-->>Owner: Explain why and require a fresh choice
    end
    Engine->>Engine: Commit the run and start receipt
  end
  opt Classic Git
    Engine->>Repo: Publish the tracker checkpoint
    break Checkpoint not confirmed
      Engine-->>Owner: Restore access and retry with the same request ID, not a second start
    end
  end
  alt New GitHub.com planner
    Engine->>Engine: Refresh local GitHub copy and check the admitted default
    Engine->>Workspace: Seed independent clone or clone directly
    Workspace->>Repo: Fetch default from real origin if seeded
    opt Transient fetch failure
      Workspace->>Workspace: Verify exact retained commit or hold
    end
    Workspace->>Repo: Verify remote run branch is absent
    Engine->>Workspace: Check out and verify the selected commit
    Engine->>Repo: Recheck repository identity, default branch and open issue
    Engine->>Engine: Recheck ownership and access, record planning source
  else Classic Git
    Engine->>Workspace: Prepare private checkout from local target
  end
  Engine->>SDK: Start planner with bundled planner package
  SDK->>Workspace: Write plan and ADR
  Engine->>Workspace: Validate and commit
  Engine->>Repo: Publish branch and create draft PR
  Engine-->>Owner: Present plan
  Owner->>Engine: Approve revision
  loop Pieces in dependency order
    Engine->>SDK: Implement, test and gather requested evidence
    SDK->>Workspace: Edit files and run commands
    opt Screenshots staged
      Engine->>Repo: Publish evidence and link it in the draft PR
    end
    Engine->>Workspace: Verify changes and commit
    Engine->>Repo: Publish changes
    Engine->>SDK: Review or address findings
    Engine->>Workspace: Validate review and changes
    Engine->>Repo: Publish review document and check results
  end
  Engine->>Workspace: Test merge against base
  opt Resolution required
    Engine->>SDK: Run resolver turn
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
merge. The [runtime matrix](../runtime-capability-matrix.md#limits-and-recovery) covers limits and recovery.

[Local phases](../../../src/server/slices/runs/runtimes/factory-managed/) · [Bundled packages](../../../agents/) ·
[ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md) ·
[ADR 0044](../../adr/0044-github-repository-cache.md) · [Stop and restart](s11-stop-and-recovery.md)
