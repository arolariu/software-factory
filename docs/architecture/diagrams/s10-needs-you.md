# S10 · Owner decisions

How does the portal submit an action without assuming an old view is still valid?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  participant Store
  Portal->>Factory: Read run and available actions
  Factory-->>Portal: State, revision, blockers and reasons
  opt Run has a pull request
    Portal->>Factory: Read live pull request
    Factory-->>Portal: Revision, mergeability and checks or unavailable
    Note over Factory: Reading cached PR evidence does not extend its 15-second lifetime
    Portal->>Portal: Show evidence separately from command availability
    opt Review finding on a matching head and exact path
      Portal->>Factory: Read file by head, base snapshot, file ID and proof
      Portal->>Portal: Locate the finding or explain missing coordinates
      Owner->>Portal: Optionally mark a file viewed at this revision
      Note over Portal: Temporary read failures hide evidence, not local progress
      Portal->>Portal: Restore marks only for verified files at the same revision and binding
    end
  end
  opt Unsent feedback
    Portal->>Portal: Bind plan feedback to its revision and conflict guidance to its attempt
  end
  opt Owner compares adjacent revisions
    Portal->>Portal: Open and focus the comparison once, not on each poll
  end
  Owner->>Portal: Decide plan or request an available retry
  Portal->>Portal: Check current access and reviewed target before and after CSRF
  break Target, ownership or availability changed
    Portal-->>Owner: Request a fresh review without sending the command
  end
  opt Conflict retry
    Portal->>Portal: Recheck attempt, pending request and access after CSRF
  end
  Portal->>Factory: Send request ID and decision or action
  Factory->>Store: Check receipt and ownership
  alt Matching replay
    Factory-->>Portal: Recorded result
  else Stale revision or unavailable action
    Factory-->>Portal: Problem, refresh details
  else Valid command
    Factory->>Store: Persist decision and receipt
    Factory-->>Portal: Accepted
    Factory->>Factory: Advance eligible work
  end
```

The view is advisory; the server checks the current state. A plan decision names
the revision. A merge uses a separate operation bound to the reviewed head and
chosen method. The portal cancels dispatch on a changed comparison or loss of
verified access during confirmation. Classic Git also binds the reviewed base and ownership epoch.
Accepting a retry is not proof that work succeeded.
Changing the plan revision retires the old plan feedback, not answers to open
questions or guidance for pending retries. Resolving an action or confirming
discard removes the corresponding drafts. An unresolved conflict retry keeps its
original request for the same attempt. A failed write can offer a local copy of unsent text without
retrying the command. Confirmed sign-out or loss of access retires those copies.

[Action availability](../../../src/server/slices/runs/states.ts) · [Commands](../../../src/server/slices/runs/commands/commands.ts) ·
[Engine](../../superpowers/specs/2026-11-29-run-engine-design.md#owner-commands)
