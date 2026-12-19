# S4 · Draft and publish a work item

When does Copilot see context, and when does the repository receive a write?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  participant SDK as Tool-less Copilot session
  participant Repo as GitHub or Classic Git
  Owner->>Portal: Enter idea or edit fields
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
    opt Whole-draft suggestion applied
      Portal->>Portal: Keep the original and applied fields for comparison
      Portal-->>Owner: Show changes or ask for full-text review if a line or edit limit is exceeded
    end
    Owner->>Portal: Review and edit
    opt Undo would discard later edits
      Portal->>Owner: Ask before replacing the affected fields
    end
  end
  Owner->>Portal: Create issue or save changes
  Portal->>Factory: Submit fields
  Factory->>Repo: Create or update issue
  Repo-->>Factory: Result
  Factory-->>Portal: Issue details or problem
```

In both issue editors, Enter continues Markdown lists but leaves fenced and
indented code to the browser's normal text editing.
The server reads documentation without cloning the repository. [Classic Git](../../operations.md#classic-git)
stores complete issues and comments on the artifact branch. A failed suggestion
does not replace the current editor contents. A run start is separate from publishing.
[M3](m3-draft-states.md) covers proposed persistent drafts, not today's composer.

[Composer](../../../src/web/slices/issues/IssuesPage.svelte) · [HTTP routes](../../../src/server/core/composition/portal-routes.ts) ·
[ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)
