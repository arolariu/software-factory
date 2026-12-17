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
  opt Unsent feedback
    Portal->>Portal: Keep an in-memory draft for this connection, run and revision
  end
  Owner->>Portal: Decide plan or request an available retry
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
the revision. A merge uses a separate operation bound to the expected head SHA.
Accepting a retry is not proof that work succeeded.
The portal removes drafts for resolved actions, superseded revisions or a
confirmed discard. A failed write can offer a local copy of unsent text without
retrying the command. Confirmed sign-out or loss of access retires those copies.

[Action availability](../../../src/server/slices/runs/states.ts) · [Commands](../../../src/server/slices/runs/commands/commands.ts) ·
[Engine](../../superpowers/specs/2026-11-29-run-engine-design.md#owner-commands)
