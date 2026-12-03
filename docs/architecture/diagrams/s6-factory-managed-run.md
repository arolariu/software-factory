# S6 · Factory-managed run

**Question it answers:** how does one local session change files in a task workspace, and how does the factory turn that change into one draft pull request, from the owner's start (including a wait in `queued`) to the pull request?

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Factory as Factory (run engine and factory-managed adapter)
  participant Session as Copilot runtime (local session)
  participant Workspace as Task workspace
  participant Connector
  participant Platform as Platform (GitHub or Azure DevOps)

  Owner->>Portal: Configure run, factory-managed, Start run
  Portal->>Factory: start, runtime factory-managed
  Factory->>Factory: probe grants, permissions, Copilot, runtime and git
  alt Task-session slot taken
    Factory-->>Portal: 202, run queued (SESSION_SLOT_BUSY)
    Note over Factory: Queued runs start oldest first when the slot frees.
  else Slot free
    Factory-->>Portal: 202, run working
  end
  Factory->>Factory: Take the slot, run.started, phase implement
  Factory->>Connector: getWorkItem, and gitCredentials for the clone
  Connector-->>Factory: Work item, short-lived credential held in memory
  Factory->>Platform: Shallow fetch of the base branch over HTTPS
  Factory->>Workspace: Check out the tree, git directory beside it, hooks off, no submodules
  Factory->>Session: Create the session in the tree, file tools, permission handler, empty Copilot home
  Factory->>Session: Prompt, with the work item fenced as untrusted data
  loop Until the session ends its turn
    Session->>Factory: Permission request (kind and path)
    Factory-->>Session: Allow file tools inside the tree, deny everything else
    Session->>Workspace: View, create, edit or search files
    opt The session asks a question
      Session->>Factory: Request for user input
      Factory->>Portal: question Needs you item
      break No answer within 30 minutes
        Factory->>Session: End the session
        Factory->>Portal: Run needs_attention (QUESTION_TIMED_OUT), workspace kept 24 hours
      end
      Owner->>Portal: Answer
      Portal->>Factory: answer
      Factory->>Session: Answer into the session
    end
    opt The owner steers
      Owner->>Portal: Steer message
      Portal->>Factory: steer
      Factory->>Session: Message into the session
    end
  end
  Session-->>Factory: Turn ended, with a summary
  Factory->>Session: Close the session, release the slot
  Factory->>Workspace: Review the diff (git status)
  alt Refused (outside the tree, .git, workflows, links, LFS, or no change)
    Factory->>Portal: Run needs_attention, with the reason and the paths
    Note over Factory,Workspace: Nothing is pushed. The workspace is kept 24 hours.
  else Accepted
    Factory->>Workspace: One commit as the owner, with the Software-Factory-Run trailer
    Factory->>Factory: Reserve push_branch with the commit SHA
    Factory->>Connector: gitCredentials for the push
    Connector-->>Factory: Short-lived credential held in memory
    Factory->>Platform: Push the SHA to factory/run-id-slug, never with force
    Factory->>Platform: Read the remote branch head
    Factory->>Factory: Confirm push_branch, reserve open_pull_request
    Factory->>Connector: openPullRequest, draft, Fixes and the issue number or a work-item link, marker
    Connector->>Platform: Create the draft PR
    Platform-->>Connector: PR number and URL
    Connector-->>Factory: Platform reference
    Factory->>Factory: Confirm open_pull_request, run ready_for_review
    Factory->>Workspace: Delete the workspace
    Factory->>Portal: Run page shows the draft PR
  end
  Note over Owner,Platform: The owner reviews the PR on the platform, where CI runs. A merge or close completes the run.
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call or a message |
| Dashed arrow | A reply or a result |
| `alt`, `opt`, `loop`, `break` boxes | Branches, optional steps, the session's turn, and the exit when a question times out |

## Notes

- Everything drawn is planned: `main` has no local sessions, workspaces or git writes. SDK calls and event names are assumptions to confirm in the spike (ADR 0013 rule 21; assumptions A1 to A6 in the design).
- The slot holds one task session per instance; drafting sessions never use it. Releasing it when the session ends lets the next queued run start while this run commits, pushes and opens its pull request.
- Not drawn: **Stop** at any point aborts the session, deletes the workspace and writes nothing more; the 30-minute active-time cap ends the session with `needs_attention`; a factory restart during the session gives `needs_attention` (`SESSION_LOST`), and a restart during the push or the pull request is reconciled through the effect ledger, never repeated blindly.
- On Azure DevOps the connector links the work item to the pull request, in the same call or as a `link_work_item` effect ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)).
- Run states, Needs you kinds and effect kinds are proposed in ADR 0018; event kinds in ADR 0020 (proposed). Reason codes, `GIT_UNAVAILABLE` and the refusal reasons among them, are proposed in the designs.

## Sources

[ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [Factory-managed runtime and work-item drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [Runtime contract design](../../superpowers/specs/2026-11-29-runtime-contract-design.md) · [L2 · Issue to PR, factory-managed](l2-issue-to-pr-factory-managed.md)
