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
  Portal->>Portal: Match titles against loaded open issues in the checked target
  opt Upload screenshots
    opt Paste or drop
      Portal->>Owner: Preview locally and identify repository and readers
      Owner->>Portal: Confirm selected images
    end
    Portal->>Factory: Upload attachments
    Factory->>Repo: Write validated artifacts
    Factory-->>Portal: Per-image receipt or recovery status
    opt Compare screenshots
      Portal->>Portal: Select two allowed previews and synchronize zoom and pan
    end
  end
  opt Generate or enhance
    Portal->>Factory: Request issue or field suggestion
    Factory->>Repo: Read bounded committed documentation
    Factory->>SDK: Send fenced context
    SDK-->>Factory: Structured suggestion
    Factory-->>Portal: Validated result or explicit problem
    opt Long description
      Portal->>Owner: Review included text and omitted suffix before applying
    end
    opt Whole-draft or single-field suggestion applied
      Portal->>Portal: Keep original and applied values for changed fields
    end
    Owner->>Portal: Review and edit
    opt Undo suggestion
      opt Undo would discard later edits
        Portal->>Owner: Name the conflicting fields and ask first
      end
      opt No conflict or confirmed unchanged review
        Portal->>Portal: Restore only affected fields without saving
      end
    end
  end
  alt Brainstorm a new text-only issue
    Portal->>Factory: Read authorized library or open workspace by ID
    Factory-->>Portal: Scoped counts and sessions or saved board, no model work
    Portal->>Factory: Request availability and enabled models
    Factory-->>Portal: Capacity, supported effort and available token prices
    Portal->>Portal: Suggest a cost-aware starting choice
    Owner->>Portal: Choose peers and start
    Portal->>Factory: Copy draft and reserve capacity for 2 to 20 peers
    opt Start confirmation lost during navigation
      alt Check the library or retry the same request
        Portal->>Factory: Open the saved board or explicitly retry the original request ID
        Factory-->>Portal: Return the existing receipt if accepted
      else Confirm Start over
        Portal->>Portal: Forget the pending request without cancelling server work
      end
    end
    Factory->>Repo: Read bounded context
    opt Recent issues, documentation or labels unverified
      Factory-->>Portal: Name missing sources in the private board detail
    end
    Note over Factory,SDK: Fresh sessions per stage, one turn at a time on each of up to three processes
    loop Up to three automatic rounds
      Factory->>SDK: Each peer proposes independently
      SDK-->>Factory: Validated contributions
      Factory->>SDK: Each peer reviews the idea with all other proposals
      SDK-->>Factory: Individual verdicts and reasons
      Factory->>SDK: Rotating writer sees all proposals and verdicts
      SDK-->>Factory: Summary and candidate for connector preparation
      Factory->>Factory: Commit recap and immutable version together
      Note over Factory,SDK: At most one format correction per reply and three per round
      Factory->>Factory: Account for calls even if replies are invalid or cancelled
      Factory-->>Portal: After each commit, send ID, sequence and state
      Portal->>Factory: Read new posts and current version
      Portal->>Portal: Show committed messages and recaps independently of animation
      opt Owner steers during discussion
        Portal->>Factory: Save guidance, cancel stale work and invalidate votes
        Factory->>SDK: Drain old sessions before reopening the same roster
      end
    end
    Factory->>Factory: Release team without changing saved consensus
    opt Paused before a draft was saved
      Portal->>Factory: Check remaining steps and repository context
      Factory-->>Portal: Retry estimate or fresh review estimate
      Owner->>Portal: Confirm the reviewed cost and scope
      Portal->>Factory: Submit attempt, sequence and plan ID
      Factory->>Factory: Validate remaining models and open the required sessions
      Factory->>Repo: Recheck context before the first recovery turn
      alt Still matches the confirmed plan
        Factory->>SDK: Finish only the authorized work
      else Context changed during setup
        Factory-->>Portal: Pause for a new estimate and confirmation
      end
    end
    opt Owner reviews wording after unanimous idea verdicts or legacy draft vote
      Portal->>Factory: Approve version and sequence
      Factory->>Factory: Reserve one creation and recheck content
      Factory->>Repo: Create with GitHub marker or Classic Git request ID
      Repo-->>Factory: Confirmation or unresolved outcome
      Factory-->>Portal: Created issue or recovery action
      opt Confirmed issue detail available
        Portal->>Portal: Carry row into the matching Issues queue until Sync catches up
      end
    end
  else Minimize draft
    Portal->>Portal: Cancel suggestions and keep the draft with any pending Classic Git creation ID
  else Discard draft
    opt Draft has text, labels or uploads
      Portal->>Owner: Keep editing or discard this draft?
      opt Confirmed, unchanged draft with uploads
        Portal->>Factory: Request cleanup of this attachment batch
        Factory-->>Portal: Cleanup confirmed or uncertain
      end
    end
  else Create issue or save changes
    Owner->>Portal: Publish or save
    opt Classic Git issue creation
      Portal->>Portal: Reuse the pending request ID only for matching submissions
    end
    Portal->>Factory: Submit fields
    Factory->>Repo: Create or update issue
    Repo-->>Factory: Result
    Factory-->>Portal: Issue details or problem
    opt Created issue with a requested run
      break Sync exposed the issue and the owner chose a start on its row
        Portal-->>Owner: Do not revive the older launch even if the newer CSRF read was cancelled
      end
      break Queue and portal see different generations of the connection
        Portal-->>Owner: Refresh connections and reopen the published issue
      end
      opt Default launch
        Portal->>Factory: Read available runtimes and models
      end
      opt Issue offers a run and the selected runtime is available
        Portal->>Factory: Fetch CSRF
        Portal->>Portal: Recheck the pending command, owner, connection and current access
        break Row access stale or original binding retired
          Portal-->>Owner: No start sent
        end
        Portal->>Factory: Start with a separate request ID and the reviewed connection generation
        opt Overlapping retry with identical inputs
          Factory->>Factory: Share the first admission instead of probing again
        end
        Factory->>Factory: Recheck the binding, current grant and Team runs policy after provider reads
      end
      alt No usable offer or a definite refusal
        Portal-->>Owner: Keep the issue, explain why and allow new work items
        opt Issue hidden by filters or collapsed
          Owner->>Portal: Reveal issue in the checked repository
        end
        Owner->>Portal: Reload options without starting work
        Portal-->>Owner: Require a fresh runtime choice
      else Start sent but unconfirmed, including a failed Classic Git checkpoint
        Portal->>Portal: Keep the command in Issues while access stays checked, even if the row closes
        Portal-->>Owner: Offer the exact retry only with current access to the same connection
      else Run confirmed
        Factory-->>Portal: Link the run even if the row is collapsed
        Portal->>Portal: Keep the link through older reads and unrelated pages
      end
    end
    opt Confirmed edit conflict
      Owner->>Portal: Compare with latest
      Portal->>Factory: Read editable fields and revision
      Portal->>Portal: Check field availability and format before matching text
      Portal->>Owner: Resolve competing changes before a separate save
    end
  end
```

In both issue editors, Enter continues Markdown lists but leaves fenced and
indented code to the browser's normal text editing.
An empty draft closes without a prompt. Cancelling discard leaves the composer
intact. A confirmed discard clears only the reviewed connection's draft and
reports uncertain screenshot cleanup; removing Markdown alone never requests cleanup.
Switching or discarding a draft also clears its custom launch instructions.
An explicit retry of an unconfirmed run start keeps the original launch inputs
and request ID without publishing the issue again. For a new launch, repository
options cannot replace an absent issue offer, even for a custom run.
If Classic Git creation is uncertain, the connection's in-memory draft keeps the
submitted fields and request ID. An explicit retry compares the trimmed title and
body, labels and any attachment batch and referenced receipt IDs sent to the factory.
Matching submissions reuse the ID even after edits or navigation. A different submission,
successful publication, discarding the draft or losing access retires that ID.
A brainstorm receipt does not settle a separate pending Classic Git submission.
The server reads documentation without cloning the repository. [Classic Git](../../operations.md#classic-git)
stores complete issues and comments on the artifact branch. A failed suggestion
does not replace the current editor contents. A run start is separate from publishing.
[M3](m3-draft-states.md) covers pausing, archiving, continuing one round and
rechecking an uncertain creation. Leaving the workspace only detaches the view.

[Composer](../../../src/web/slices/issues/components/IssueComposerPanel.svelte) · [Issue routes](../../../src/server/slices/issues/routes.ts) ·
[Current composer](../../../src/web/slices/issues/IssuesPage.svelte) · [Composer component](../../../src/web/slices/issues/components/IssueComposerPanel.svelte) ·
[HTTP routes](../../../src/server/core/composition/portal-routes.ts) · [Issue routes](../../../src/server/slices/issues/routes.ts) ·
[ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) ·
[Proposed ADR 0035](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md)
