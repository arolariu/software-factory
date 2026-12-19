# S4 · Draft and publish a work item

When does Copilot see context, and when does the repository receive a write?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  participant SDK as Tool-free Copilot sessions
  participant Repo as GitHub or Classic Git
  Owner->>Portal: Enter idea or edit fields
  alt Brainstorm a new text-only issue
    Portal->>Factory: Request availability and enabled models
    Factory-->>Portal: Capacity, supported effort and available token prices
    Portal->>Portal: Suggest a cost-aware starting choice
    Owner->>Portal: Choose peers and start
    Portal->>Factory: Copy draft and reserve capacity for 2 to 20 peers
    Factory->>Repo: Read bounded context
    Factory->>SDK: Open one session per peer on up to three processes
    Note over Factory,SDK: One turn per process at a time. Same bounded board context per stage.
    loop Up to three automatic rounds
      Factory->>SDK: Each peer proposes independently
      SDK-->>Factory: Validated contributions
      Factory->>SDK: Rotating writer revises
      SDK-->>Factory: Candidate for connector preparation
      Factory->>Factory: Save immutable version
      Factory->>SDK: All peers review that version
      SDK-->>Factory: Individual votes and objections
      Factory-->>Portal: After each commit, send ID, sequence and state
      Portal->>Factory: Read new posts and current version
      Portal->>Portal: Show committed messages in Event horizon and the log
      opt Owner steers during discussion
        Portal->>Factory: Save guidance, cancel stale work and invalidate votes
      end
    end
    Factory->>Factory: Release team at consensus or pause
    opt Owner approves unanimous version
      Portal->>Factory: Approve version and sequence
      Factory->>Factory: Reserve one creation and recheck content
      Factory->>Repo: Create with GitHub marker or Classic Git request ID
      Repo-->>Factory: Confirmation or unresolved outcome
      Factory-->>Portal: Created issue or recovery action
    end
  else Ordinary creation or edit
    opt Upload screenshots
      Portal->>Factory: Upload attachments
      Factory->>Repo: Write validated artifacts
    end
    opt Generate or enhance
      Portal->>Factory: Request issue or field suggestion
      Factory->>Repo: Read bounded committed documentation
      Factory->>SDK: Send fenced context
      SDK-->>Factory: Structured suggestion
      Factory-->>Portal: Validated result or explicit problem
      Portal->>Portal: Keep original and applied fields for comparison and undo
      Owner->>Portal: Review and edit
    end
    Owner->>Portal: Create issue or save changes
    Portal->>Factory: Submit fields
    Factory->>Repo: Create or update issue
    Repo-->>Factory: Result
    Factory-->>Portal: Issue details or problem
  end
```

In both issue editors, Enter continues Markdown lists but leaves fenced and
indented code to the browser's normal text editing.
The server reads documentation without cloning the repository. [Classic Git](../../operations.md#classic-git)
stores complete issues and comments on the artifact branch. A failed suggestion
does not replace the current editor contents. A run start is separate from publishing.
[M3](m3-draft-states.md) covers pausing, archiving, continuing one round and
rechecking an uncertain creation. Closing the dialog only detaches the view.

[Composer](../../../src/web/slices/issues/IssuesPage.svelte) · [HTTP routes](../../../src/server/core/composition/portal-routes.ts) ·
[ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) ·
[Proposed ADR 0035](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md)
