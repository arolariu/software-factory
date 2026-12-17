# S2 · Connect a repository and Sync

What does connecting a GitHub repository read, and where can it write?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  participant Queue as Sync queue
  participant GitHub
  Owner->>Portal: Connect repository
  Portal->>Factory: Select repository under grant
  Factory->>GitHub: Verify identity and access
  Factory->>Factory: Record connection
  Factory->>Queue: Schedule Sync
  opt Artifact storage available
    Factory->>GitHub: Inspect or initialize owner artifact branch
  end
  loop Per source
    Queue->>GitHub: Read source pages
    alt Read succeeds
      Queue->>Factory: Publish snapshot and freshness
    else Incomplete or refused
      Queue->>Factory: Record source problem
    end
  end
  Portal->>Factory: Read a source
  Factory-->>Portal: Source state and available results
```

An unavailable source can trigger a bounded recovery through the existing queue.
That is not a synchronous provider fetch inside the read. Manual and automatic
Sync share the same connection-generation guard. Sync itself is read-only;
initializing the artifact branch is a separate write.

[Sync implementation](../../../src/server/slices/repositories/sync.ts) ·
[Artifact branch](../data-model.md#artifact-branch) · [Issue decisions](../../adr/issue-decisions.md#repositories-and-work-items)
