# S10 · Owner decisions

How does the portal submit an action without assuming an old view is still valid?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Factory
  participant Store
  participant Repo as Repository
  Portal->>Factory: Read run and available actions
  Factory-->>Portal: State, revision, blockers and reasons
  opt Unsent feedback
    Portal->>Portal: Keep drafts by connection and run, binding plan feedback to its revision
  end
  Owner->>Portal: Decide on a plan or request an action
  Portal->>Factory: Send request ID and decision or action
  Factory->>Store: Check requester, ownership and receipt
  alt Matching replay
    Factory-->>Portal: Recorded result
  else New request
    opt Approval, scope recheck or piece decision
      Factory->>Factory: Serialize with the engine
      Factory->>Store: Recheck local access and receipt
      break Request already committed while queued
        Factory-->>Portal: Recorded result or request ID conflict
      end
      Factory->>Repo: Verify ownership, target, head and complete scope or review evidence
      Factory->>Factory: Recheck the owner session and binding
    end
    Factory->>Store: Check receipt, state, epoch and versions in a transaction
    alt Stale or unavailable
      opt Decision withdrawn or refreshed
        Factory->>Store: Commit the change and activity without a success receipt
        opt Classic Git
          Factory->>Repo: Flush the updated checkpoint
        end
      end
      Factory-->>Portal: Problem, refresh details
    else Valid command
      Factory->>Store: Commit choice, activity, schedule and receipt together
      opt Classic Git
        Factory->>Repo: Flush the updated checkpoint
      end
      Factory-->>Portal: Accepted
      opt Owner authorized one fix
        Factory->>Repo: Revalidate current ownership, head and disclosure on advance
        Factory->>Store: Claim decision with the fix session by version
        Note over Store,Factory: Only the request counts a cycle, not the claim or a replay
        Factory->>Factory: Dispatch one scoped fix and independently review the result
      end
    end
  end
```

The view is advisory; the server checks the current state. A plan decision names
the revision. A merge uses a separate operation bound to the expected head SHA.
Accepting a retry is not proof that work succeeded.
At the API, a scope recheck names the hold. A piece decision names the piece,
review attempt, current PR head and decision ID. A fix request grants one
additional cycle. Acceptance keeps the unresolved evidence. A read-only
recheck can replace a decision but cannot authorize an agent or a workflow.

Changing the plan revision retires the old plan feedback, not answers to open
questions or guidance for pending retries. Resolving an action or confirming
discard removes the corresponding drafts. A failed write can offer a local copy of unsent text without
retrying the command. Confirmed sign-out or loss of access retires those copies.

[Action availability](../../../src/server/slices/runs/states.ts) · [Commands](../../../src/server/slices/runs/commands/commands.ts) ·
[Engine](../../superpowers/specs/2026-11-29-run-engine-design.md#owner-commands)
